// Which endpoint answers which chat. Different conversations want different models: a stream of group
// chatter is fine on a small local endpoint that costs nothing, while the owner's private chat may want a
// hosted model that can actually reason. So the decision is made per inbound message, not per process.
//
// What this module deliberately is not:
//   - It does not call an endpoint. chatCompletion() in ../llm.mjs owns the HTTP and the retry policy, and
//     resolveApiKey() owns the credential lookup, so a routing decision here can neither leak a key nor
//     invent a second, weaker notion of one. Nothing in this file touches an environment variable or
//     prints a secret.
//   - It does not read files. Config in, decision out, which is what keeps the tests pure and offline.
//
// A profile states only what differs; everything else is merged onto `defaultLlm`, so timeoutMs, retries
// and maxTokens stay identical across routes instead of drifting per profile. Falling back is an ordered
// list of profile names. A broken config is reported by validate() rather than thrown at start-up: a relay
// that cannot route should still answer from its own llm section.
import path from 'node:path'
import { describeEndpoint, resolveApiKey } from '../llm.mjs'

// Past this many hops a fallback chain is a mistake in the config, not a plan. It also bounds the list the
// relay will try, so a wide fan-out cannot turn one inbound message into a dozen model calls.
const MAX_CANDIDATES = 8

// Keys that configure routing itself and therefore must not be copied into the llm request shape.
const META_KEYS = ['description', 'fallback']

function asObject (value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function asList (value) {
  if (value === null || value === undefined) return []
  return (Array.isArray(value) ? value : [value]).map(item => String(item ?? '').trim()).filter(Boolean)
}

/**
 * @param routes - `{ default, profiles: { name: { baseURL, model, ..., fallback: [name] } }, byChat, byNeed }`
 * @param options.defaultLlm - the relay's `llm` section, inherited by every profile
 * @param options.log - logger with `warn()`
 */
export function createRouter (routes, { defaultLlm = {}, log = console } = {}) {
  const spec = asObject(routes)
  const base = asObject(defaultLlm)
  const defaultProfile = String(spec.default ?? '').trim()

  const profiles = new Map()
  for (const [rawName, rawProfile] of Object.entries(asObject(spec.profiles))) {
    const name = String(rawName).trim()
    if (!name) continue
    const source = asObject(rawProfile)
    const llm = { ...base }
    for (const field of Object.keys(source)) {
      if (META_KEYS.includes(field)) continue
      llm[field] = source[field]
    }
    profiles.set(name, {
      name,
      // The merged request shape. Callers get a copy from pick(), so mutating one reply's config cannot
      // rewrite the profile for every later message.
      llm,
      description: String(source.description ?? ''),
      fallback: asList(source.fallback),
    })
  }

  // byChat keys are the relay's own chat keys (`group:222`, or `platform:group:222` on other adapters),
  // kept verbatim: they are compared, never used as a path. byNeed keys are lowercase so `Vision` works.
  const byChat = new Map(Object.entries(asObject(spec.byChat)).map(([key, value]) => [String(key).trim(), String(value ?? '').trim()]))
  const byNeed = new Map(Object.entries(asObject(spec.byNeed)).map(([key, value]) => [String(key).trim().toLowerCase(), String(value ?? '').trim()]))

  const warned = new Set()
  function noteUnknown (label, name, where) {
    if (warned.has(where)) return
    warned.add(where)
    log.warn?.(`routes: ${label} "${name}" is not a profile; messages that match it use the next rule`)
  }

  function entry (profile, source) {
    return { name: profile.name, source, llm: { ...profile.llm } }
  }

  /** The profile this chat is pinned to, derived from the relay's own chat keys. */
  function chatName (inbound) {
    const keys = []
    if (typeof inbound === 'string') keys.push(inbound)
    else if (inbound && typeof inbound === 'object') {
      keys.push(inbound.chatKey)
      if (inbound.chat) keys.push(`${inbound.chat.kind}:${inbound.chat.id}`)
    }
    for (const key of keys) {
      const name = byChat.get(String(key ?? '').trim())
      if (name) return name
    }
    return ''
  }

  function needName (needs) {
    for (const need of asList(needs)) {
      const name = byNeed.get(need.toLowerCase())
      if (name) return name
    }
    return ''
  }

  function candidates (inbound, needs) {
    const first = pick(inbound, needs)
    if (!first) return []
    const out = []
    const seen = new Set()
    const queue = [first]
    while (queue.length && out.length < MAX_CANDIDATES) {
      const current = queue.shift()
      if (seen.has(current.name)) continue
      seen.add(current.name)
      out.push(current)
      for (const name of profiles.get(current.name)?.fallback ?? []) {
        const next = profiles.get(name)
        if (next && !seen.has(next.name)) queue.push(entry(next, 'fallback'))
      }
    }
    return out
  }

  /** The one profile to try first: byChat beats byNeed beats default. null means "use config.llm". */
  function pick (inbound, needs) {
    const chat = chatName(inbound)
    if (chat) {
      const profile = profiles.get(chat)
      if (profile) return entry(profile, 'chat')
      noteUnknown('byChat', chat, `chat:${chat}`)
    }
    const need = needName(needs)
    if (need) {
      const profile = profiles.get(need)
      if (profile) return entry(profile, 'need')
      noteUnknown('byNeed', need, `need:${need}`)
    }
    if (defaultProfile) {
      const profile = profiles.get(defaultProfile)
      if (profile) return entry(profile, 'default')
      noteUnknown('default', defaultProfile, `default:${defaultProfile}`)
    }
    return null
  }

  /** Route table as an operator wants to see it: model and host per profile, never a key. */
  function listProfiles () {
    return [...profiles.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(profile => ({
        name: profile.name,
        model: profile.llm.model || '',
        endpoint: describeEndpoint(profile.llm),
        host: (() => { try { return new URL(profile.llm.baseURL).host } catch { return path.basename(String(profile.llm.baseURL || '')) } })(),
        // Only the name of the variable, and whether a key resolved: the value never leaves llm.mjs.
        apiKeyEnv: profile.llm.apiKeyEnv || '',
        hasKey: Boolean(resolveApiKey(profile.llm)),
        reasoningEffort: profile.llm.reasoningEffort || '',
        temperature: profile.llm.temperature ?? null,
        fallback: [...profile.fallback],
        description: profile.description,
      }))
  }

  /** Every cycle in the fallback graph, reported once per cycle rather than once per rotation. */
  function findCycles () {
    const found = []
    const reported = new Set()
    const walk = (name, chain) => {
      const profile = profiles.get(name)
      if (!profile) return
      const at = chain.indexOf(name)
      if (at >= 0) {
        const cycle = chain.slice(at)
        const key = [...cycle].sort().join(',')
        if (!reported.has(key)) {
          reported.add(key)
          found.push(`${[...cycle, name].join(' -> ')}`)
        }
        return
      }
      chain.push(name)
      for (const next of profile.fallback) walk(next, chain)
      chain.pop()
    }
    for (const name of profiles.keys()) walk(name, [])
    return found
  }

  /**
   * Every configuration error, as strings. Deliberately does not throw: the relay logs these at start-up
   * and keeps running on its `llm` section, because a typo in a route table should not silence the bot.
   */
  function validate () {
    const errors = []
    if (!profiles.size) errors.push('routes: profiles is empty, every message will use the relay llm section')
    if (!defaultProfile) errors.push('routes: default is not set')
    else if (!profiles.has(defaultProfile)) errors.push(`routes: default "${defaultProfile}" is not a profile`)
    for (const [key, name] of byChat) {
      if (!name) errors.push(`routes: byChat "${key}" has no profile name`)
      else if (!profiles.has(name)) errors.push(`routes: byChat "${key}" points at unknown profile "${name}"`)
    }
    for (const [need, name] of byNeed) {
      if (!name) errors.push(`routes: byNeed "${need}" has no profile name`)
      else if (!profiles.has(name)) errors.push(`routes: byNeed "${need}" points at unknown profile "${name}"`)
    }
    for (const profile of profiles.values()) {
      for (const name of profile.fallback) {
        if (!profiles.has(name)) errors.push(`routes: profile "${profile.name}" falls back to unknown profile "${name}"`)
      }
      // A profile that cannot be called turns routing into a request-time failure, which the caller has no
      // way to distinguish from an endpoint that is simply down.
      if (!profile.llm.baseURL) errors.push(`routes: profile "${profile.name}" has no baseURL`)
      if (!profile.llm.model) errors.push(`routes: profile "${profile.name}" has no model`)
    }
    for (const cycle of findCycles()) errors.push(`routes: fallback cycle ${cycle}`)
    return errors
  }

  return {
    pick,
    candidates,
    profiles: listProfiles,
    validate,
    default: () => defaultProfile || null,
    stats: () => ({ profiles: profiles.size, default: defaultProfile || null, byChat: byChat.size, byNeed: byNeed.size, errors: validate().length }),
  }
}
