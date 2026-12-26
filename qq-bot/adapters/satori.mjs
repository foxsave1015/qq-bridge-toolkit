// Satori adapter: the official-QQ-bot route, which needs no signing service and no process injection.
//
//   QQ 开放平台 bot (AppID/Secret)  <->  gateway Satori (default :5600)  <->  this adapter
//
// Facts here come from the gateway's own protocol documentation, not recollection:
//   - HTTP and WS share one port (5600); every standard call is `POST /v1/<resource>.<method>`
//   - required headers: Satori-Platform and Satori-User-ID; Authorization: Bearer <token> when set
//   - events arrive over `ws://<host>:5600/v1/events`, the client IDENTIFIES with {op:3,body:{token}},
//     the server answers READY {op:4, body:{logins}}, then pushes EVENT {op:0}; keepalive is op:1/op:2
//   - platform ids: `qq` for official bots (adapter luckylillia-qq), `ntqq` for personal accounts;
//     the legacy `llonebot` value now returns 403 login not found
//
// Capabilities are deliberately conservative. Anything the shipped docs did not confirm to me is false,
// because an adapter that promises `quote` and then sends an element the platform rejects fails inside
// somebody else's chat client.
import { makeInbound } from '../core/bus.mjs'

export const SATORI_CAPABILITIES = {
  quote: false,
  mediaLocal: false,
  mediaUrl: true,
  editMessage: false,
  typingIndicator: false,
  proactive: true,
  // QQ's built-in face palette has no counterpart in the official-bot surface this adapter speaks.
  builtInFaces: false,
}

const OP = { EVENT: 0, PONG: 2, IDENTIFY: 3, READY: 4 }

const asId = value => String(value ?? '').trim()

/** Map normalized outgoing parts onto Satori elements. Unsupported kinds are dropped with a reason. */
export function toElements (parts, { onRefused = () => {} } = {}) {
  const out = []
  for (const part of parts ?? []) {
    switch (part.kind) {
      case 'text': if (part.text) out.push({ type: 'text', data: { text: part.text } }); break
      case 'image':
        if (part.url) out.push({ type: 'image', data: { url: part.url, source: '' } })
        else onRefused(new Error('satori: local image upload is not implemented; pass a url'))
        break
      case 'voice':
        if (part.url) out.push({ type: 'audio', data: { url: part.url } })
        else onRefused(new Error('satori: local voice upload is not implemented; pass a url'))
        break
      case 'video':
        if (part.url) out.push({ type: 'video', data: { url: part.url } })
        else onRefused(new Error('satori: local video upload is not implemented; pass a url'))
        break
      case 'file':
        if (part.url) out.push({ type: 'file', data: { url: part.url, name: part.name ?? '' } })
        else onRefused(new Error('satori: local file upload is not implemented; pass a url'))
        break
      case 'mention': out.push({ type: 'at', data: { id: asId(part.id) } }); break
      case 'quote': onRefused(new Error('satori: quoting is not declared as supported by this adapter')); break
      case 'face': onRefused(new Error('satori: built-in QQ faces do not exist on this platform')); break
      default: onRefused(new Error(`satori: unsupported part kind ${part.kind}`))
    }
  }
  return out
}

/** One Satori message event -> normalized Inbound. Returns null for anything not worth a turn. */
export function parseEvent (event, { selfId = '', platform = 'qq' } = {}) {
  if (!event || typeof event !== 'object') return null
  if (event.type !== 'message' || !event.detail) return null
  const detail = event.detail
  const elements = Array.isArray(detail.content) ? detail.content : [{ type: 'text', data: { text: String(detail.content ?? '') } }]
  const text = elements
    .filter(el => el?.type === 'text')
    .map(el => String(el?.data?.text ?? ''))
    .join('\n')
    .trim()
  const described = elements
    .filter(el => el?.type && el.type !== 'text')
    .map(el => `[user sent a ${el.type}]`)
  const body = [text, ...described].filter(Boolean).join('\n')
  const channel = asId(detail.channel_id ?? detail.guild_id)
  const sender = asId(detail.user?.id)
  if (!channel || !sender) return null
  const isGroup = detail.guild_id !== undefined && detail.guild_id !== null && detail.guild_id !== ''
  return makeInbound({
    id: asId(detail.message_id ?? detail.id),
    platform: 'satori',
    chat: { kind: isGroup ? 'group' : 'private', id: channel },
    sender: { id: sender, name: asId(detail.user?.name ?? detail.user?.id), isOwner: false },
    text: body,
    segments: elements,
    atMe: elements.some(el => el?.type === 'at' && asId(el?.data?.id) === asId(selfId)) || /@/.test(text),
    poke: false,
    replyTo: null,
    raw: { platform: detail.platform ?? platform, adapter: detail.adapter, ...detail },
  })
}

/**
 * @param config - `{ baseUrl, token | tokenEnv, platform, selfId, fetchImpl, webSocketFactory }`
 * `webSocketFactory` is injectable so the event loop is testable without a network, and so an operator on
 * Node < 22 can supply `ws`.
 */
export function createSatoriAdapter ({ baseUrl = 'http://127.0.0.1:5600', token, tokenEnv = 'SATORI_TOKEN', platform = 'qq', selfId = '', fetchImpl = globalThis.fetch, webSocketFactory, log = console } = {}) {
  const secret = () => token || (tokenEnv ? process.env[tokenEnv] : '') || ''
  const origin = () => String(baseUrl).replace(/\/+$/, '')
  const wsUrl = () => `${origin().replace(/^http/, 'ws')}/v1/events`

  async function call (method, params = {}) {
    const key = secret()
    const response = await fetchImpl(`${origin()}/v1/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'satori-platform': platform,
        'satori-user-id': asId(selfId),
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify(params),
    })
    const payload = await response.json().catch(() => null)
    if (!response.ok) {
      // Never echo the URL beyond origin: the platform headers identify the account, and a future
      // token-in-query implementation would leak through a full URL.
      throw new Error(`satori ${method} -> http ${response.status}`)
    }
    if (payload && typeof payload === 'object' && payload.result === undefined && payload.error) {
      throw new Error(`satori ${method}: ${JSON.stringify(payload.error).slice(0, 200)}`)
    }
    return payload?.result ?? payload ?? null
  }

  return {
    name: 'satori',
    capabilities: SATORI_CAPABILITIES,
    // Satori pushes over a WebSocket, not an HTTP webhook: there is nothing to verify on the request.
    // The relay treats a missing verifyWebhook as "no HTTP inbound", so this stays honest.
    verifyWebhook: undefined,
    parse: (event, options = {}) => parseEvent(event, { selfId: options.selfId ?? selfId, platform: options.platform ?? platform }),
    async send (inbound, parts) {
      const content = toElements(parts, { onRefused: error => log.warn?.(`relay: ${error.message}`) ?? console.warn(error.message) })
      if (!content.length) return null
      return call('message.create', { channel_id: inbound.chat.id, content })
    },
    async listLogins () { return call('login.list', {}) },
    async me () {
      const data = await call('login.get', {})
      if (data?.id) selfId = asId(data.id)
      return data
    },
    /**
     * Open the event stream. Returns a controller with stop(); the callback receives raw Satori events
     * which the relay then normalizes through parse(). Reconnect is exponential and capped.
     */
    subscribe (onEvent, { pingEveryMs = 30_000 } = {}) {
      const Factory = webSocketFactory ?? globalThis.WebSocket
      if (!Factory) throw new Error('satori: no WebSocket implementation available (Node >= 22 provides one; otherwise pass webSocketFactory)')
      // The injected factory is constructed, so tests must pass a class-like constructor rather than a
      // plain arrow function; globalThis.WebSocket is itself one.
      const open = url => new Factory(url)
      let socket = null
      let stopped = false
      let backoff = 1000
      let pingTimer = null
      let connectAttempt = 0

      const connect = () => {
        if (stopped) return
        connectAttempt += 1
        socket = open(wsUrl())
        socket.addEventListener?.('open', () => {
          backoff = 1000
          const key = secret()
          socket.send(JSON.stringify({ op: OP.IDENTIFY, body: { token: key } }))
          pingTimer = setInterval(() => { try { socket.send(JSON.stringify({ op: 1, body: {} })) } catch { /* closing */ } }, pingEveryMs)
          pingTimer.unref?.()
        })
        socket.addEventListener?.('message', raw => {
          let frame
          try { frame = JSON.parse(typeof raw === 'string' ? raw : raw?.data ?? raw) } catch { log.warn?.('satori: non-JSON frame ignored'); return }
          if (frame.op === OP.READY) { log.info?.(`satori: ready, logins=${frame?.body?.logins?.length ?? 0}`); return }
          if (frame.op === OP.PONG || frame.op === 2) return
          if (frame.op === OP.EVENT || frame.op === 0) { onEvent(frame); return }
          // Satori also emits op 5 (meta) and unknown future ops: never assume, but never crash.
          log.debug?.(`satori: unhandled op ${frame.op}`)
        })
        socket.addEventListener?.('close', () => {
          if (pingTimer) clearInterval(pingTimer)
          if (stopped) return
          const wait = Math.min(30_000, backoff)
          backoff = Math.min(30_000, backoff * 2)
          log.warn?.(`satori: event socket closed, reconnecting in ${wait} ms (attempt ${connectAttempt})`)
          const timer = setTimeout(connect, wait)
          timer.unref?.()
        })
        socket.addEventListener?.('error', error => { log.warn?.(`satori: socket error: ${error?.message ?? 'unknown'}`) })
      }
      connect()
      return {
        stop () {
          stopped = true
          if (pingTimer) clearInterval(pingTimer)
          try { socket?.close?.() } catch { /* already closed */ }
        },
        socketOf: () => socket,
      }
    },
    call,
  }
}
