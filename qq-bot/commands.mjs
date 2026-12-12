// Local commands that answer without calling the model, plus pairing-code allowlisting.
//
// Cost control and administration: every "/" turn below is free, and a stranger asking to be allowed
// must be approved by an owner, who can hand out a short one-time code in private chat. The revocation
// rule follows the official dsh-qqbot: a code minted before someone was removed cannot re-add them.
import { randomUUID } from 'node:crypto'

const CODE_TTL_MS = 10 * 60_000
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function shortCode () {
  const bytes = Buffer.from(randomUUID().replace(/-/g, ''), 'hex')
  let out = ''
  for (let i = 0; i < 6; i += 1) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length]
  return out
}

export function parseCommand (text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed.startsWith('/')) return null
  const [name, ...rest] = trimmed.slice(1).split(/\s+/)
  return { name: (name || '').toLowerCase(), args: rest }
}

export const HELP = [
  '/help — this list',
  '/status — model, endpoint, token usage, active chats',
  '/listen [minutes] — keep answering this chat without being mentioned (default 5, max 30)',
  '/listen off — end the window',
  "/forget — drop this chat's stored context",
  '/allow <qq> | /allow group:<id> — owner only',
  '/ignore <qq> | /ignore group:<id> — owner only',
  '/pair — owner only: print a one-time code valid for 10 minutes',
  '/pair <CODE> — anyone: add yourself to the allowlist with a code an owner issued',
  '/who — owner only: list allowlisted chats',
]

/**
 * @param state - mutable relay state: { allowFrom:Set, ownerIds:Set, codes:Map, usage:{...}, startedAt }
 * @param api - { wakeGate, history: {clear(key)}, config, log }
 */
export function createCommands (state, api) {
  const isOwner = key => state.ownerIds.has(key) || state.ownerIds.has(key.split(':')[1] ?? '')

  function mintCode (forKey) {
    const code = shortCode()
    state.codes.set(code, { code, mintedAt: Date.now(), mintedFor: forKey, usedBy: null, revokedOwnerSnapshot: [...state.allowFrom] })
    return code
  }

  async function run (event, chatKey, text) {
    const command = parseCommand(text)
    if (!command) return null
    const { name, args } = command
    const owner = isOwner(chatKey)

    switch (name) {
      case 'help':
        return { reply: HELP.join('\n') }

      case 'status': {
        const stats = api.stats?.() ?? {}
        const u = state.usage
        return {
          reply: [
            `model: ${stats.endpoint ?? '(unknown)'}`,
            `reasoning: ${api.config.llm.reasoningEffort || 'default'}`,
            `calls: ${u.calls}, tokens in/out: ${u.promptTokens}/${u.completionTokens}`,
            `last latency: ${u.lastLatencyMs ?? '-'} ms, avg: ${u.calls ? Math.round(u.totalLatencyMs / u.calls) : '-'} ms`,
            `allowFrom: ${state.allowFrom.size}, owners: ${state.ownerIds.size}`,
            `wake windows open: ${stats.listening ?? 0}, dedupe cache: ${stats.deduped ?? 0}`,
            `uptime: ${Math.round((Date.now() - state.startedAt) / 1000)}s`,
          ].join('\n'),
        }
      }

      case 'who':
        if (!owner) return { reply: 'owner only.' }
        return { reply: [...state.allowFrom].sort().join('\n') || '(empty)' }

      case 'allow': {
        if (!owner) return { reply: 'owner only. A stranger can use /pair <CODE> with a code an owner printed.' }
        const target = normalizeTarget(args[0], event)
        if (!target) return { reply: 'usage: /allow 123456789 | /allow group:123456789' }
        state.allowFrom.add(target)
        return { reply: `allowed ${target}` }
      }

      case 'ignore': {
        if (!owner) return { reply: 'owner only.' }
        const target = normalizeTarget(args[0], event)
        if (!target) return { reply: 'usage: /ignore 123456789 | /ignore group:123456789' }
        state.allowFrom.delete(target)
        // Revocation semantics: any code minted before this moment cannot bring the target back.
        for (const [code, meta] of state.codes) if (meta.mintedFor === target) state.codes.delete(code)
        return { reply: `ignored ${target}` }
      }

      case 'pair': {
        const arg = (args[0] ?? '').toUpperCase()
        if (owner && !arg) {
          const code = mintCode(chatKey)
          return { reply: `pairing code ${code} — valid 10 minutes, one use. Send /pair CODE in the chat you want to allow.` }
        }
        if (!arg) return { reply: 'usage: /pair <CODE>' }
        const meta = state.codes.get(arg)
        if (!meta) return { reply: 'no such code (codes are one-time and expire in 10 minutes).' }
        if (Date.now() - meta.mintedAt > CODE_TTL_MS) { state.codes.delete(arg); return { reply: 'that code expired.' } }
        if (meta.usedBy) return { reply: 'that code was already used.' }
        state.codes.delete(arg)
        const granted = event.message_type === 'group' ? `group:${event.group_id}` : `private:${event.user_id}`
        state.allowFrom.add(granted)
        meta.usedBy = granted
        return { reply: `added ${granted} to the allowlist` }
      }

      case 'listen': {
        const arg = (args[0] ?? '').toLowerCase()
        if (arg === 'off') { api.wakeGate.listen(chatKey, 0); return { reply: 'listen window closed' } }
        const minutes = api.wakeGate.listen(chatKey, arg ? Number(arg) : undefined)
        if (!minutes) return { reply: 'usage: /listen 5 (max 30) or /listen off' }
        return { reply: `listening to this chat for ${minutes} minute(s); every message will wake the model and cost tokens` }
      }

      case 'forget': {
        api.clearHistory?.(chatKey)
        return { reply: 'context cleared for this chat' }
      }

      default:
        return { reply: `unknown command /${name} — try /help` }
    }
  }

  return { run, HELP, isOwner }
}

function normalizeTarget (arg, event) {
  const raw = String(arg ?? '').trim()
  if (!raw) return ''
  if (/^(private|group):\d+$/.test(raw)) return raw
  if (/^\d+$/.test(raw)) return event?.message_type === 'group' && raw === String(event.group_id) ? `group:${raw}` : `private:${raw}`
  return ''
}
