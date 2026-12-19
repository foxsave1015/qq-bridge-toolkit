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

  function pokedEvent (event) {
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
   * Decide one message. Accepts either a normalized Inbound (`{ platform, chat, sender, id, atMe, poke }`,
   * preferred, platform-neutral) or a raw OneBot 11 event, so the adapter path and older callers both work.
   * Returns `{ wake, reason, duplicate, self, context }` where `context` is the list of recently recorded
   * messages that should be handed to the model when it does wake.
   */
  function decide (event, { text, senderKey, now = Date.now() } = {}) {
    prune(now)
    const normalized = Boolean(event?.platform)
    const inGroup = normalized ? event.chat?.kind === 'group' : event.message_type === 'group'
    const chat = senderKey ?? `${inGroup ? 'group' : 'private'}:${asId(inGroup ? event.group_id : event.user_id)}`
    const messageId = normalized ? asId(event.id) : asId(event.message_id)
    const key = messageId ? `${chat}|${messageId}` : ''

    if (key) {
      if (seen.has(key)) return { wake: false, reason: 'duplicate', duplicate: true, context: [] }
      seen.set(key, now + DEDUPE_MS)
    }

    const sender = normalized ? asId(event.sender?.id) : asId(event.user_id)
    if (selfUin && sender === selfUin) return { wake: false, reason: 'self', self: true, context: [] }

    const atMe = normalized ? Boolean(event.atMe) : mentioned(event)
    const poked = normalized ? Boolean(event.poke) : pokedEvent(event)
    const listenUntil = listening.get(chat)
    const listeningNow = Boolean(listenUntil && listenUntil > now)

    let wake = false
    let reason = ''
    if (atMe) { wake = true; reason = 'mention' }
    else if (poked) { wake = true; reason = 'poke' }
    else if (hitsNickname(text || '')) { wake = true; reason = 'nickname' }
    else if (!inGroup) { wake = true; reason = 'private' }
    else if (listeningNow) { wake = true; reason = 'listening' }
    else if (config.atOnlyInGroup) { wake = false; reason: 'at-only' }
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
      // An unparseable value must not silently close a window: fall back to the configured default and
      // let the caller report what it used. Only an explicit 0 (or /listen off) closes it.
      const parsed = Number(minutes)
      const span = Number.isFinite(parsed)
        ? Math.max(0, Math.min(LISTEN_MAX_MINUTES, parsed))
        : Math.max(0, Math.min(LISTEN_MAX_MINUTES, Number(config.listenDefaultMinutes) || 5))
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
 * Merge a burst of messages into one model call.
 *
 * In a group a person rarely sends one sentence: they type three messages in a row. Answering each one
 * wastes tokens and produces a bot that interrupts itself. This batches whatever arrives inside
 * `windowMs` of the previous message, but never holds a message longer than `maxWaitMs`, so a slow
 * typist still gets an answer. Timers are injected so tests never sleep.
 */
export function createDebouncer ({ windowMs = 1200, maxWaitMs = 6000, setTimer = setTimeout, clearTimer = clearTimeout, now = () => Date.now() } = {}) {
  const pending = new Map()

  function schedule (chatKey, state) {
    if (state.timer) clearTimer(state.timer)
    // the clock is injected rather than read from Date.now inside: a test that injects setTimer but not time
    // cannot pin the arithmetic, and this number used to be 399 on Windows CI and 400 everywhere else
    const sinceFirst = Math.max(0, state.deadline - now())
    const delay = Math.max(0, Math.min(windowMs, sinceFirst))
    state.timer = setTimer(() => flush(chatKey), delay)
    state.timer.unref?.()
  }

  function add (chatKey, item, onFlush) {
    let state = pending.get(chatKey)
    if (!state) state = { items: [], deadline: now() + maxWaitMs, onFlush, timer: null }
    state.items.push(item)
    state.onFlush = onFlush ?? state.onFlush
    schedule(chatKey, state)
    pending.set(chatKey, state)
    return state.items.length
  }

  function flush (chatKey) {
    const state = pending.get(chatKey)
    if (!state) return []
    pending.delete(chatKey)
    if (state.timer) clearTimer(state.timer)
    const items = state.items
    // Without this the window closes and the batch vanishes: the caller never sees the messages.
    if (state.onFlush) state.onFlush(items)
    return items
  }

  return {
    add,
    flush,
    size: chatKey => pending.get(chatKey)?.items.length ?? 0,
    chats: () => [...pending.keys()],
    cancel (chatKey) {
      const state = pending.get(chatKey)
      if (state?.timer) clearTimer(state.timer)
      pending.delete(chatKey)
    },
  }
}

/**
 * Sliding-window rate limits plus a growing cooldown after failures, so a loop or an angry user cannot
 * make the relay hammer the model endpoint or the gateway.
 */
export function createRateLimiter ({ perChat = 20, perGlobal = 60, windowMs = 60_000, maxCooldownMs = 15 * 60_000 } = {}) {
  const hits = new Map()
  let globalHits = []
  const failures = new Map()

  function prune (now) {
    const cutoff = now - windowMs
    for (const [key, stamps] of hits) {
      const kept = stamps.filter(at => at > cutoff)
      if (kept.length) hits.set(key, kept)
      else hits.delete(key)
    }
    globalHits = globalHits.filter(at => at > cutoff)
  }

  return {
    /** @returns {{ allowed: boolean, reason?: string, retryAfterMs?: number }} */
    check (chatKey, now = Date.now()) {
      prune(now)
      const cooldownUntil = failures.get(chatKey) ?? 0
      if (cooldownUntil > now) return { allowed: false, reason: 'cooldown', retryAfterMs: cooldownUntil - now }
      const stamps = hits.get(chatKey) ?? []
      if (stamps.length >= perChat) return { allowed: false, reason: 'per-chat limit', retryAfterMs: windowMs - (now - stamps[0]) }
      if (globalHits.length >= perGlobal) return { allowed: false, reason: 'global limit', retryAfterMs: windowMs - (now - globalHits[0]) }
      stamps.push(now)
      hits.set(chatKey, stamps)
      globalHits.push(now)
      return { allowed: true }
    },
    noteFailure (chatKey, now = Date.now()) {
      const current = failures.get(chatKey) ?? 0
      const previous = Math.max(0, current - now)
      const backoff = Math.min(maxCooldownMs, Math.max(1000, previous * 2))
      failures.set(chatKey, now + backoff)
      return backoff
    },
    noteSuccess (chatKey) { failures.delete(chatKey) },
    stats: (now = Date.now()) => { prune(now); return { chats: hits.size, global: globalHits.length, cooling: [...failures].filter(([, until]) => until > now).length } },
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
