// Log levels, a bounded tail, and per-failure diagnostic references.
//
// A user on QQ cannot paste a stack trace, so every failure gets a short reference that also lands in
// the log. That turns "it replied nothing" into one grep-able id.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 }
const TAIL_LIMIT = 300
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'

export function createLogger ({ level = 'info', sink = console, tail = true } = {}) {
  const min = LEVELS[level] ?? LEVELS.info
  const lines = []
  const emit = (name, args) => {
    if (LEVELS[name] < min) return
    const line = `${new Date().toISOString()} ${name.toUpperCase()} ${args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`
    if (tail) { lines.push(line); if (lines.length > TAIL_LIMIT) lines.shift() }
    const toConsole = name === 'error' ? 'error' : name === 'warn' ? 'warn' : 'log'
    sink[toConsole]?.(line)
  }
  return {
    level: () => level,
    setLevel (next) { if (LEVELS[next]) level = next },
    debug: (...a) => emit('debug', a),
    info: (...a) => emit('info', a),
    warn: (...a) => emit('warn', a),
    error: (...a) => emit('error', a),
    tail: (count = 20) => lines.slice(-count),
    levels: Object.keys(LEVELS),
  }
}

/**
 * A diagnostic reference: short, human-typeable, and derived from something the log also carries, so
 * `relay: ref ab7k3 the model timed out` is enough to find the line later.
 */
export function makeRef (seed = '') {
  let hash = 0x811c9dc5
  for (const ch of String(seed)) { hash ^= ch.charCodeAt(0); hash = Math.imul(hash, 0x01000193) >>> 0 }
  let out = ''
  for (let i = 0; i < 5; i += 1, hash = (Math.imul(hash, 0x2545f491) >>> 0)) out += ALPHABET[hash % ALPHABET.length]
  return out
}

/**
 * Wrap one handled unit of work so a throwing feature never takes the pipeline down. Feature isolation is
 * what keeps a bad plugin or adapter from silencing the whole bot.
 */
export async function attempt (label, logger, fn, { refSeed = '' } = {}) {
  try {
    return { ok: true, value: await fn() }
  } catch (error) {
    const ref = makeRef(`${label}|${refSeed}|${error.message}`)
    logger.error(`relay: ref ${ref} ${label} failed: ${error.message}`)
    if (error.stack) logger.debug(`relay: ref ${ref} stack: ${error.stack.split('\n').slice(0, 4).join(' | ')}`)
    return { ok: false, error, ref }
  }
}
