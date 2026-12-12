// Command registry: permissions, priorities, aliases, and per-command failure isolation.
//
// Two rules the surrounding QQ bridges taught the hard way. First, a command must not be able to take the
// pipeline down - one throwing handler should cost that turn, not the bot. Second, an unallowlisted chat
// still needs a path in, which is exactly two commands: /help and /pair.
import { randomUUID } from 'node:crypto'
import { attempt } from './log.mjs'

const CODE_TTL_MS = 10 * 60_000
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function shortCode () {
  const bytes = Buffer.from(randomUUID().replace(/-/g, ''), 'hex')
  let out = ''
  for (let i = 0; i < 6; i += 1) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length]
  return out
}

export function parseCommand (text, prefix = '/') {
  const trimmed = String(text ?? '').trim()
  if (!trimmed.startsWith(prefix)) return null
  const [name, ...rest] = trimmed.slice(prefix.length).split(/\s+/)
  return { name: (name || '').toLowerCase(), args: rest }
}

export function createCommandRegistry ({ prefix = '/', log = console } = {}) {
  const entries = []

  function register (definition) {
    if (!definition?.name) throw new Error('command needs a name')
    if (typeof definition.handler !== 'function') throw new Error(`command ${definition.name} needs a handler`)
    const permission = definition.permission ?? 'allowlisted'
    if (!['anyone', 'allowlisted', 'owner'].includes(permission)) throw new Error(`command ${definition.name}: unknown permission ${permission}`)
    entries.push({
      name: definition.name.toLowerCase(),
      aliases: (definition.aliases ?? []).map(a => String(a).toLowerCase()),
      permission,
      priority: definition.priority ?? 0,
      help: definition.help ?? '',
      handler: definition.handler,
    })
    entries.sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name))
    return definition.name
  }

  function match (text) {
    const parsed = parseCommand(text, prefix)
    if (!parsed) return null
    const entry = entries.find(item => item.name === parsed.name || item.aliases.includes(parsed.name))
    return entry ? { entry, args: parsed.args, name: parsed.name } : { entry: null, args: parsed.args, name: parsed.name }
  }

  function helpLines () {
    return entries
      .filter(entry => entry.help)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(entry => `${prefix}${entry.name}${entry.aliases.length ? ` (${entry.aliases.join(', ')})` : ''} — ${entry.help}`)
  }

  /** Run one command with failure isolation; a throwing handler returns a reference, never a crash. */
  async function run (matched, ctx) {
    if (!matched?.entry) return { reply: `unknown command ${prefix}${matched?.name ?? ''} — try ${prefix}help` }
    const { entry, args } = matched
    if (entry.permission === 'owner' && !ctx.isOwner) return { reply: 'owner only.' }
    if (entry.permission === 'allowlisted' && !ctx.allowlisted) return { reply: 'not allowed here; ask an owner for a /pair code.' }
    const result = await attempt(`command ${entry.name}`, log, () => entry.handler({ ...ctx, args }), { refSeed: ctx.chatKey })
    if (!result.ok) return { reply: `that command failed (ref ${result.ref})`, ref: result.ref }
    return result.value ?? { reply: 'done' }
  }

  return { register, match, run, helpLines, list: () => entries.map(({ name, aliases, permission, priority }) => ({ name, aliases, permission, priority })) }
}

function normalizeTarget (arg, inbound) {
  const raw = String(arg ?? '').trim()
  if (!raw) return ''
  if (/^(private|group):\d+$/.test(raw)) return raw
  if (/^\d+$/.test(raw)) return inbound.chat.kind === 'group' && raw === String(inbound.chat.id) ? `group:${raw}` : `private:${raw}`
  return ''
}

/**
 * Register the built-in command set onto a registry.
 * @param registry - from createCommandRegistry
 * @param state - mutable relay state: { allowFrom:Set, ownerIds:Set, codes:Map, usage, startedAt }
 * @param api - { wakeGate, config, stats, clearHistory, logger, scheduler?, personas?, router? }
 */
export function registerBuiltins (registry, state, api) {
  const mintCode = forKey => {
    const code = shortCode()
    state.codes.set(code, { code, mintedAt: Date.now(), mintedFor: forKey, usedBy: null })
    return code
  }

  registry.register({
    name: 'help',
    permission: 'anyone',
    priority: 10,
    help: 'this list',
    handler: () => ({ reply: registry.helpLines().join('\n') }),
  })

  registry.register({
    name: 'pair',
    permission: 'anyone',
    priority: 10,
    help: 'owner: print a one-time code (10 min); anyone: /pair CODE to allow this chat',
    handler: ({ args, inbound, isOwner, chatKey }) => {
      const arg = (args[0] ?? '').toUpperCase()
      if (isOwner && !arg) return { reply: `pairing code ${mintCode(chatKey)} — valid 10 minutes, one use. Send /pair CODE in the chat you want to allow.` }
      if (!arg) return { reply: 'usage: /pair <CODE>' }
      const meta = state.codes.get(arg)
      if (!meta) return { reply: 'no such code (codes are one-time and expire in 10 minutes).' }
      if (Date.now() - meta.mintedAt > CODE_TTL_MS) { state.codes.delete(arg); return { reply: 'that code expired.' } }
      if (meta.usedBy) return { reply: 'that code was already used.' }
      // The code is kept (until it expires) with the grant recorded, so an owner can see who let whom in.
      // Deleting it here made the usedBy branch above unreachable dead code, which mutation testing caught.
      const granted = inbound.chat.kind === 'group' ? `group:${inbound.chat.id}` : `private:${inbound.sender.id}`
      state.allowFrom.add(granted)
      meta.usedBy = granted
      return { reply: `added ${granted} to the allowlist` }
    },
  })

  registry.register({
    name: 'status',
    help: 'endpoint, token usage, latency, wake windows',
    handler: () => {
      const stats = api.stats?.() ?? {}
      const u = state.usage
      return {
        reply: [
          `platform: ${stats.platform ?? '-'}  model: ${stats.endpoint ?? '(unknown)'}`,
          `reasoning: ${api.config.llm.reasoningEffort || 'default'}`,
          `calls: ${u.calls}, tokens in/out: ${u.promptTokens}/${u.completionTokens}`,
          `latency last/avg: ${u.lastLatencyMs ?? '-'} / ${u.calls ? Math.round(u.totalLatencyMs / u.calls) : '-'} ms, skipped: ${u.skipped}`,
          `allowFrom: ${state.allowFrom.size}, owners: ${state.ownerIds.size}, media: ${stats.stickers ?? 0} stickers`,
          `wake windows: ${stats.listening ?? 0}, batched: ${stats.debounced ?? 0}, dedupe cache: ${stats.deduped ?? 0}`,
          `uptime: ${Math.round((Date.now() - state.startedAt) / 1000)}s, level: ${api.logger?.level?.() ?? 'info'}`,
        ].join('\n'),
      }
    },
  })

  registry.register({ name: 'who', permission: 'owner', help: 'list allowlisted chats', handler: () => ({ reply: [...state.allowFrom].sort().join('\n') || '(empty)' }) })

  registry.register({
    name: 'allow',
    permission: 'owner',
    help: 'add a chat to the allowlist',
    handler: ({ args, inbound }) => {
      const target = normalizeTarget(args[0], inbound)
      if (!target) return { reply: 'usage: /allow 123456789 | /allow group:123456789' }
      state.allowFrom.add(target)
      return { reply: `allowed ${target}` }
    },
  })

  registry.register({
    name: 'ignore',
    permission: 'owner',
    help: 'remove a chat and invalidate codes minted for it',
    handler: ({ args, inbound }) => {
      const target = normalizeTarget(args[0], inbound)
      if (!target) return { reply: 'usage: /ignore 123456789 | /ignore group:123456789' }
      state.allowFrom.delete(target)
      for (const [code, meta] of state.codes) if (meta.mintedFor === target) state.codes.delete(code)
      return { reply: `ignored ${target}` }
    },
  })

  registry.register({
    name: 'listen',
    help: 'answer unaddressed messages here for N minutes (max 30), or /listen off',
    handler: ({ args, chatKey }) => {
      const arg = (args[0] ?? '').toLowerCase()
      if (arg === 'off') { api.wakeGate.listen(chatKey, 0); return { reply: 'listen window closed' } }
      const minutes = api.wakeGate.listen(chatKey, arg ? Number(arg) : undefined)
      if (!minutes) return { reply: 'usage: /listen 5 (max 30) or /listen off' }
      return { reply: `listening to this chat for ${minutes} minute(s); every message will wake the model and cost tokens` }
    },
  })

  registry.register({
    name: 'forget',
    aliases: ['reset'],
    help: "drop this chat's stored context",
    handler: ({ chatKey }) => { api.clearHistory?.(chatKey); return { reply: 'context cleared for this chat' } },
  })

  registry.register({
    name: 'level',
    permission: 'owner',
    help: 'debug | info | warn | error',
    handler: ({ args }) => {
      const next = (args[0] ?? '').toLowerCase()
      if (!next || !api.logger?.levels?.includes(next)) return { reply: `usage: /level ${api.logger?.levels?.join('|')}` }
      api.logger.setLevel(next)
      return { reply: `log level = ${next}` }
    },
  })

  registry.register({
    name: 'logs',
    permission: 'owner',
    help: 'last log lines, newest first',
    handler: ({ args }) => {
      const count = Math.max(1, Math.min(50, Number(args[0]) || 10))
      return { reply: (api.logger?.tail?.(count) ?? []).reverse().join('\n') || '(no log lines yet)' }
    },
  })

  registry.register({
    name: 'debounce',
    permission: 'owner',
    help: 'merge a burst into one call: <ms> or off',
    handler: ({ args }) => {
      const arg = (args[0] ?? '').toLowerCase()
      if (arg === 'off') { api.setDebounceMs?.(0); return { reply: 'debounce off: every message is answered on its own' } }
      const ms = Number(arg)
      if (!Number.isFinite(ms) || ms < 0 || ms > 10000) return { reply: 'usage: /debounce 1200 (0-10000 ms) or /debounce off' }
      api.setDebounceMs?.(ms)
      return { reply: `merging messages that arrive within ${ms} ms of each other` }
    },
  })

  registry.register({
    name: 'persona',
    help: 'list | <name> | off — per-chat system prompt',
    handler: ({ args, chatKey }) => {
      if (!api.personas) return { reply: 'personas are not configured on this relay' }
      const arg = (args[0] ?? '').toLowerCase()
      if (!arg || arg === 'list') {
        const names = api.personas.list?.() ?? []
        const current = api.personas.personaFor?.(chatKey)?.name ?? '(default)'
        return { reply: `current: ${current}\navailable: ${names.join(', ') || '(none — drop <name>.md into the persona directory)'}` }
      }
      if (arg === 'off') { api.personas.clearForChat(chatKey); return { reply: 'this chat is back on the default prompt' } }
      const name = arg.replace(/\.md$/, '')
      try { api.personas.resolve(name) } catch (error) { return { reply: error.message } }
      api.personas.setForChat(chatKey, name)
      return { reply: `this chat now uses persona "${name}"` }
    },
  })

  registry.register({
    name: 'model',
    permission: 'owner',
    help: 'list the configured model profiles (never the keys)',
    handler: () => {
      const profiles = api.router?.profiles?.() ?? []
      const lines = profiles.map(entry => {
        if (typeof entry === 'string') return entry
        return `${entry.name ?? '?'}  ${entry.llm?.baseURL ?? ''} ${entry.llm?.model ?? ''}`.trim()
      })
      return { reply: lines.length ? lines.join('\n') : 'single endpoint from llm config' }
    },
  })

  return registry
}

/**
 * Back-compatible entry point: build a registry with the built-ins wired in and expose the old run()
 * signature so existing callers keep working while commands become a registry.
 */
export function createCommands (state, api) {
  const registry = createCommandRegistry({ log: api.log ?? console })
  registerBuiltins(registry, state, api)
  return {
    registry,
    HELP: registry.helpLines(),
    isOwner: key => state.ownerIds.has(key) || state.ownerIds.has(key.split(':')[1] ?? ''),
    async run (inbound, chatKey, text) {
      const matched = registry.match(text)
      if (!matched) return null
      return registry.run(matched, {
        chatKey,
        inbound,
        text,
        isOwner: state.ownerIds.has(chatKey) || state.ownerIds.has(String(inbound?.sender?.id ?? '')),
        allowlisted: state.allowFrom.has(chatKey),
      })
    },
  }
}
