/**
 * OneBot 11 bridge: inbound QQ messages drive a DeepSeek Harness session, and the session's answer
 * goes back through the OneBot HTTP API.
 *
 * Verified extension points only: `ctx.webServer.register` (node http handler), `ctx.agents`
 * (create / resume / get, `followup`), `createUserMessage`, `expandAssistantStream`, and the
 * `assistant/message` + `turn/end` session events.
 *
 * Safety defaults, all fail-closed: no token environment variable means the route answers 503;
 * an empty `allowFrom` means every sender is ignored; the reply is truncated to `maxReplyChars`.
 * A remote chat that can start an agent is remote execution: point `workspacePath` at a scratch
 * directory and list only your own QQ ids before enabling this in practice.
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, expandAssistantStream } from '@deepseek-ai/dsh-llm'

/** Services this plugin needs; missing ones leave it inactive instead of throwing. */
export const inject = ['webServer', 'agents']

/** Cordis plugin identity. */
export const name = 'onebot-bridge'

const DEFAULT_PATH = '/onebot'
const DEFAULT_MAX_BODY_BYTES = 64 * 1024
const DEFAULT_MAX_REPLY_CHARS = 1000

/** Read one incoming body with a hard cap, returning the raw bytes, or null when over the cap. */
async function readRaw(req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** Constant-time compare that does not leak the length either. */
function safeEqual(a, b) {
  const left = Buffer.from(String(a))
  const right = Buffer.from(String(b))
  return left.length === right.length && timingSafeEqual(left, right)
}

/**
 * Webhook auth used by LuckyLilliaBot / LLOneBot and go-cqhttp style reporters: the shared token is the
 * HMAC-SHA1 key over the raw request body, sent as `X-Signature: sha1=<hex>` next to `X-Self-ID`.
 */
function signatureMatches(raw, header, secret) {
  const given = String(header || '')
  if (!given.toLowerCase().startsWith('sha1=')) return false
  return safeEqual(given, `sha1=${createHmac('sha1', secret).update(raw).digest('hex')}`)
}

function respond(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

/**
 * Register the inbound route and the outbound reply path.
 * @param ctx - Host context carrying the web server and agent registry.
 * @param config - Row config: `onebotUrl`, `path`, `tokenEnv`, `allowFrom`, `workspacePath`,
 *   `agentPreset`, `maxBodyBytes`, `maxReplyChars`.
 */
export function apply(ctx, config) {
  const listenPath = config.path || DEFAULT_PATH
  const tokenEnv = config.tokenEnv || ''
  const workspacePath = config.workspacePath || ''
  const allowFrom = new Set((config.allowFrom || []).map(String))
  const maxReplyChars = config.maxReplyChars || DEFAULT_MAX_REPLY_CHARS
  const maxBodyBytes = config.maxBodyBytes || DEFAULT_MAX_BODY_BYTES

  /** chat key -> { sessionId, busy, answered } — answered tracks whether the current turn
   * produced an outbound message yet, which is what makes a silent error turn detectable. */
  const chats = new Map()
  /** session id -> chat key, so the event listener knows whom to answer. */
  const sessions = new Map()

  if (allowFrom.size === 0) {
    ctx.logger?.warn?.('onebot-bridge: allowFrom is empty, so every inbound message will be ignored')
  }
  // The sibling bridge's §4: an unset preset slot is not "no tools", it is the host's default
  // preset, which is `standard` — full local tools. A bot answering strangers should never sit
  // on that by accident, so say it out loud at startup instead of discovering it in an incident.
  if (!config.agentPreset) {
    ctx.logger?.warn?.('onebot-bridge: agentPreset is unset; sessions will run on the host default preset '
      + '(standard), which carries local tools — wrong shape for a chat-facing bot, see docs/UPSTREAM.md')
  }
  if (!tokenEnv) {
    ctx.logger?.warn?.('onebot-bridge: tokenEnv is unset, so the inbound route will refuse requests')
  } else if (!process.env[tokenEnv]) {
    ctx.logger?.warn?.(`onebot-bridge: tokenEnv names ${tokenEnv}, which is not set in this process environment; `
      + 'the inbound route will refuse requests until it is (a restart is needed after editing $DSH_HOME/.env)')
  }

  const token = () => (tokenEnv ? process.env[tokenEnv] : undefined)

  const senderKey = event => {
    const id = event.message_type === 'group' ? event.group_id : event.user_id
    return `${event.message_type || 'private'}:${id}`
  }

  async function sendTo(text, event) {
    const url = config.onebotUrl
    if (!url) return
    const bearer = token()
    // OneBot 11 declares these ids as numbers; a reply built from a map key arrives as a string.
    const id = value => (/^\d+$/.test(String(value)) ? Number(value) : value)
    const body = {
      message_type: event.message_type,
      group_id: event.message_type === 'group' ? id(event.group_id) : undefined,
      user_id: event.message_type === 'group' ? undefined : id(event.user_id),
      message: text.length > maxReplyChars ? `${text.slice(0, maxReplyChars - 1)}…` : text,
    }
    try {
      await fetch(`${url.replace(/\/$/, '')}/send_msg`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
        body: JSON.stringify(body),
      })
    } catch (error) {
      ctx.logger?.warn?.(`onebot-bridge: send_msg failed: ${error}`)
    }
  }

  /** Feed one message to the session bound to a chat, creating or resuming it as needed. */
  async function dispatch(event) {
    const key = senderKey(event)
    const parts = (Array.isArray(event.message) ? event.message : [{ type: 'text', text: String(event.message || '') }])
      .filter(part => part?.type === 'text')
      // OneBot 11 nests the text as data.text; the flat part.text shape only shows up in hand-made payloads.
      .map(part => String(part.data?.text ?? part.text ?? ''))
      .join('\n')
      .trim()
    if (!parts) return

    let chat = chats.get(key)
    if (!chat) {
      chat = { sessionId: null, busy: false, answered: false }
      chats.set(key, chat)
    }
    let agent = chat.sessionId ? ctx.agents.get(brandString(chat.sessionId)) : undefined
    if (!agent) {
      const sessionId = chat.sessionId || brandString(randomUUID())
      const options = { sessionId, meta: { cwd: workspacePath, ...(config.agentPreset ? { agentPreset: config.agentPreset } : {}) } }
      const handle = chat.sessionId ? await ctx.agents.resume(options) : await ctx.agents.create(options)
      chat.sessionId = String(sessionId)
      sessions.set(chat.sessionId, key)
      agent = handle.agent
      // The handle is kept for the process lifetime: one durable session per chat.
      ctx.effect(() => () => handle.dispose())
    }
    if (chat.busy) {
      await sendTo('上一条还在处理，这条已经排进同一个会话。', event)
    }
    chat.busy = true
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: `[onebot ${key}] ${parts}` }],
      source: { kind: 'user' },
    }))
  }

  /** Answer the chat when a turn settles, using the committed assistant text. */
  ctx.on('session/event', (session, event) => {
    const key = sessions.get(String(session.id))
    if (key === undefined) return
    if (event.type === 'assistant/message') {
      let text = ''
      for (const { chunk } of expandAssistantStream(event.data.stream)) {
        if (chunk.type === 'text-delta') text += chunk.text
      }
      if (text.trim()) {
        const chat = chats.get(key)
        if (chat) chat.answered = true
        void sendTo(text.trim(), { message_type: key.split(':')[0],
          group_id: key.startsWith('group:') ? key.slice(6) : undefined,
          user_id: key.startsWith('private:') ? key.slice(8) : undefined })
      }
    }
    if (event.type === 'turn/end') {
      const chat = chats.get(key)
      if (chat) {
        const reason = String(event.data?.reason ?? '')
        // A turn that dies before producing text is invisible from the chat side — the
        // sibling bridge's P0, and the reason this line exists. Say one short sentence
        // instead of letting the user stare at nothing.
        if (!chat.answered && reason && reason !== 'completed') {
          void sendTo(`这回合没跑成（${reason}），智能体没有回复。可以稍后再发一次。`, {
            message_type: key.split(':')[0],
            group_id: key.startsWith('group:') ? key.slice(6) : undefined,
            user_id: key.startsWith('private:') ? key.slice(8) : undefined,
          })
        }
        chat.answered = false
        chat.busy = false
      }
    }
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: listenPath,
    handler: async (req, res) => {
      if (req.method !== 'POST') return respond(res, 405, { error: 'POST only' })
      const secret = token()
      if (!secret) return respond(res, 503, { error: 'bridge not configured: set tokenEnv and the named environment variable' })
      // The signature covers the raw bytes, so the body has to be read before the request is accepted.
      const raw = await readRaw(req, maxBodyBytes)
      if (raw === null) return respond(res, 400, { error: 'body over the size cap' })
      const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
      if (!safeEqual(bearer, secret) && !signatureMatches(raw, req.headers['x-signature'], secret)) {
        return respond(res, 401, { error: 'bad token' })
      }
      let event
      try {
        event = JSON.parse(raw.toString('utf8'))
      } catch {
        return respond(res, 400, { error: 'expected a JSON body' })
      }
      if (!event || typeof event !== 'object') return respond(res, 400, { error: 'expected a JSON object' })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
      if (event.post_type !== 'message') return
      if (!allowFrom.has(senderKey(event))) {
        ctx.logger?.info?.(`onebot-bridge: ignored message from ${senderKey(event)} (not in allowFrom)`)
        return
      }
      try {
        await dispatch(event)
      } catch (error) {
        ctx.logger?.error?.(`onebot-bridge: dispatch failed: ${error}`)
      }
    },
  }))
}
