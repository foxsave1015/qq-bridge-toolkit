// Which inbound messages deserve a model call, and which are only recorded.
//
// Ported from what the surrounding QQ bridges do (sj244/dsh-qq-bridge's wake policy,
// tencent-connect/dsh-qqbot's access modes and pairing codes). The motivation is cost and safety:
// a group that is not addressed must not burn tokens on every message, and the bot must never reply
// to its own outgoing messages - self-echo loops are the classic way a QQ bot takes itself down.
const DEDUPE_MS = 60_000
const LISTEN_MAX_MINUTES = 30

/** OneBot 11 declares these ids as numbers, but they arrive as strings from JSON or map keys. */
const asId = value => String(value ?? '').trim()

export function dedupeKey (event) {
  const id = asId(event?.message_id)
  if (!id || id === '0') return ''
  const chat = event?.message_type === 'group' ? `group:${asId(event.group_id)}` : `private:${asId(event.user_id)}`
  return `${chat}|${id}`
}

/**
 * @param config - `{ selfUin, nicknames, requireMention, atOnlyInGroup, wakeProbability, listenDefaultMinutes }`
 * @param log - optional logger
 */
export function createWakeGate (config, { log = console, random = Math.random } = {}) {
  const seen = new Map()
  // chat key -> expiry timestamp while a follow-up window is open
  const listening = new Map()
  // chat key -> recent messages that were recorded but did not wake the model
  const buffer = new Map()
  const BUFFER_LIMIT = 200
  let selfUin = asId(config.selfUin)

  function prune (now) {
    for (const [key, expiry] of seen) if (expiry <= now) seen.delete(key)
    for (const [key, until] of listening) if (until <= now) listening.delete(key)
  }

  function mentioned (event) {
    const segments = Array.isArray(event.message) ? event.message : []
    const target = selfUin || asId(event.self_id)
    return segments.some(part => part?.type === 'at' && (!target || asId(part?.data?.qq) === target))
  }

  function poked (event) {
    // A nudge arrives as a notice/event; if a gateway reports it in the message body we still catch it.
    return event?.post_type === 'notice' && (event.sub_type === 'poke' || event.poke_action === 0)
      || /戳一戳|\[poke\]/i.test(String(event?.raw_message ?? ''))
  }

  function hitsNickname (text) {
    const names = (config.nicknames || []).map(String).filter(Boolean)
    return names.some(name => text.includes(name))
  }

  function remember (key, entry) {
    const list = buffer.get(key) ?? []
    list.push(entry)
    if (list.length > BUFFER_LIMIT) list.splice(0, list.length - BUFFER_LIMIT)
    buffer.set(key, list)
  }

  /**
   * Decide one event. Returns `{ wake, reason, duplicate, self, context }` where `context` is the list of
   * recently recorded messages that should be handed to the model when it does wake.
   */
  function decide (event, { text, senderKey, now = Date.now() } = {}) {
    prune(now)
    const key = dedupeKey(event)
    if (key) {
      if (seen.has(key)) return { wake: false, reason: 'duplicate', duplicate: true, context: [] }
      seen.set(key, now + DEDUPE_MS)
    }

    const sender = asId(event.user_id)
    if (selfUin && sender === selfUin) return { wake: false, reason: 'self', self: true, context: [] }

    const chat = senderKey ?? (event.message_type === 'group' ? `group:${asId(event.group_id)}` : `private:${asId(event.user_id)}`)
    const atMe = mentioned(event)
    const inGroup = event.message_type === 'group'
    const listenUntil = listening.get(chat)
    const listeningNow = Boolean(listenUntil && listenUntil > now)

    let wake = false
    let reason = ''
    if (atMe) { wake = true; reason = 'mention' }
    else if (poked(event)) { wake = true; reason = 'poke' }
    else if (hitsNickname(text || '')) { wake = true; reason = 'nickname' }
    else if (!inGroup) { wake = true; reason = 'private' }
    else if (listeningNow) { wake = true; reason = 'listening' }
    else if (config.atOnlyInGroup) { wake = false; reason = 'at-only' }
    else if (config.requireMention === false) {
      const chance = Math.max(0, Math.min(1, config.wakeProbability ?? 0))
      wake = random() < chance
      reason = wake ? 'probability' : 'probability-skipped'
    } else { wake = false; reason = 'no-mention' }

    const entry = { at: now, from: sender, text: text ?? '' }
    if (!wake) {
      remember(chat, entry)
      return { wake: false, reason, context: [] }
    }
    const context = buffer.get(chat) ?? []
    buffer.set(chat, [])
    return { wake: true, reason, context, listeningUntil: listenUntil ?? null }
  }

  return {
    decide,
    setSelfUin (uin) { selfUin = asId(uin) },
    selfUin: () => selfUin,
    /** Open a follow-up window for one chat so unaddressed group messages also wake the model. */
    listen (chat, minutes = config.listenDefaultMinutes ?? 5) {
      const span = Math.max(0, Math.min(LISTEN_MAX_MINUTES, Number(minutes) || 0))
      if (span === 0) { listening.delete(chat); return 0 }
      listening.set(chat, Date.now() + span * 60_000)
      return span
    },
    listeningUntil: chat => listening.get(chat) ?? null,
    buffered: chat => buffer.get(chat) ?? [],
    recent: () => ({ deduped: seen.size, chats: listening.size }),
  }
}

/**
 * Fetch the gateway's own QQ number so self-echo can be filtered. `get_login_info` is a standard
 * OneBot 11 action and is present in the gateway's shipped action list.
 */
export async function discoverSelfUin (onebotUrl, token, { log = console } = {}) {
  try {
    const response = await fetch(`${onebotUrl.replace(/\/+$/, '')}/get_login_info`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: '{}',
    })
    const json = await response.json().catch(() => null)
    const uin = json?.data?.user_id ?? json?.data?.uin
    if (!uin) { log.warn?.('relay: get_login_info returned no user_id; self-echo filtering stays off'); return '' }
    return asId(uin)
  } catch (error) {
    log.warn?.(`relay: get_login_info failed (${error.message}); self-echo filtering stays off`)
    return ''
  }
}
