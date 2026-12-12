// Per-chat personas: the system prompt lives in a markdown file, and each chat says which file it wants.
//
// A personality is text someone edits, so it stays reviewable as `<name>.md` rather than a JSON string
// next to the rest of the config. compose() is the whole contract with the relay: the output is the file
// body plus the caller's own capability note, and nothing here adds a line of its own. That is the point
// - this prompt goes out to a stranger on QQ, so an agent framework's tool guide or assistant identity
// must never ride along (see the header of qq-bot/qq_relay.mjs).
//
// Two refusals shape the rest of the file:
//   - Reaching outside its directory. A persona name arrives from a chat command, so `../x` has to be
//     unspellable: the name is matched against a narrow character class first, and the resolved path is
//     then re-checked with the single underRoots test that media, vision and speech already share.
//   - Taking the pipeline down over one typo. resolve() throws with a locatable message, personaFor()
//     answers null so the caller falls back to config.systemPrompt. A missing personality should cost one
//     chat its tone of voice, not every reply.
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { underRoots } from './media.mjs'

// One character class for two jobs: it names a file on disk, and it is a string a stranger can type into
// a chat command. Path separators, dots and spaces therefore cannot appear at all.
const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/
const OVERRIDES_FILE = 'overrides.json'
const PROMPT_EXT = '.md'

// Front matter is a deliberate subset: scalar `key: value` lines between two `---` rules, and only these
// keys. A YAML parser would be a dependency, and a persona needs none of lists, anchors or nesting.
const META_KEYS = ['name', 'description', 'model', 'reasoningEffort', 'temperature']

const unquote = value => {
  const text = String(value).trim()
  if (text.length > 1 && ((text[0] === '"' && text.at(-1) === '"') || (text[0] === "'" && text.at(-1) === "'"))) return text.slice(1, -1)
  return text
}

/**
 * `true` for a name this module will accept, so a command can answer "no, and why" instead of catching an
 * exception thrown by a typo nobody meant.
 */
export function isPersonaName (value) {
  return typeof value === 'string' && NAME_RE.test(value)
}

function rejectName (raw) {
  throw new Error(`persona name ${raw === undefined ? '(missing)' : `"${String(raw).slice(0, 80)}"`} is not allowed: use letters, digits, "-" and "_", 1-64 characters`)
}

/**
 * The one place a persona path is built. The name is validated, joined, resolved, and then handed to the
 * shared whitelist - belt and braces, because a second caller in another module could otherwise invent a
 * looser rule and quietly open the directory.
 */
function personaFile (dir, name) {
  if (!isPersonaName(name)) rejectName(name)
  const file = underRoots(path.join(dir, `${name}${PROMPT_EXT}`), [dir])
  if (!file) throw new Error(`persona "${name}" resolves outside ${dir}; refusing`)
  return file
}

function parseDocument (raw) {
  const lines = String(raw ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return { meta: {}, body: lines.join('\n'), unterminated: false }
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
  if (end === -1) return { meta: {}, body: lines.join('\n'), unterminated: true }
  const meta = {}
  for (const line of lines.slice(1, end)) {
    const text = line.trim()
    if (!text || text.startsWith('#')) continue
    const split = text.indexOf(':')
    if (split === -1) continue
    const key = text.slice(0, split).trim()
    if (!META_KEYS.includes(key)) continue
    meta[key] = unquote(text.slice(split + 1))
  }
  return { meta, body: lines.slice(end + 1).join('\n'), unterminated: false }
}

function toNumber (meta, key, file, log) {
  if (meta[key] === undefined || meta[key] === '') return null
  const value = Number(meta[key])
  if (!Number.isFinite(value)) {
    log.warn?.(`personas: ${file} declares ${key} "${meta[key]}" which is not a number; ignoring it`)
    return null
  }
  return value
}

/**
 * Build the persona store for one directory.
 * @param dir - directory holding `<name>.md` files; also holds `overrides.json`
 * @param options.log - logger with `warn()` (core/log.mjs shape or console)
 */
export function loadPersonas (dir, { log = console } = {}) {
  if (!dir || typeof dir !== 'string') throw new Error('personas: a directory is required')

  const overridesFile = path.join(dir, OVERRIDES_FILE)
  const overrides = { default: '', chats: new Map() }

  // Same recovery stance as scheduler/core/schedule.mjs: a half-written override file must not stop the
  // relay. Keep an unreadable copy, start empty, say so with the file name in the message.
  function loadOverrides () {
    overrides.default = ''
    overrides.chats = new Map()
    let raw
    try { raw = readFileSync(overridesFile, 'utf8') } catch { return }
    let doc
    try { doc = JSON.parse(raw) } catch (error) {
      const backup = path.join(dir, `overrides.corrupt-${process.pid}.json`)
      try { renameSync(overridesFile, backup) } catch { /* the next save overwrites it */ }
      log.warn?.(`personas: ${overridesFile} is not valid JSON (${error.message}); starting with no overrides, unreadable copy kept as ${path.basename(backup)}`)
      return
    }
    if (!doc || typeof doc !== 'object') {
      log.warn?.(`personas: ignoring ${overridesFile}: expected a JSON object`)
      return
    }
    if (isPersonaName(doc.default)) overrides.default = doc.default
    else if (doc.default) log.warn?.(`personas: ${overridesFile} default ${JSON.stringify(doc.default)} is not a valid persona name; ignored`)
    for (const [key, value] of Object.entries(doc.chats ?? {})) {
      if (isPersonaName(value)) overrides.chats.set(String(key), value)
      else log.warn?.(`personas: ${overridesFile} chat "${key}" -> ${JSON.stringify(value)} is not a valid persona name; ignored`)
    }
  }

  function saveOverrides () {
    const doc = {
      version: 1,
      default: overrides.default || null,
      chats: Object.fromEntries([...overrides.chats].sort((a, b) => a[0].localeCompare(b[0]))),
    }
    mkdirSync(dir, { recursive: true })
    // Write-then-rename: a crash mid-write leaves the previous mapping intact instead of a truncated one.
    const tmp = `${overridesFile}.${process.pid}.tmp`
    try {
      writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
    } catch (error) {
      // The mapping stays in memory only: a partial file is worse than a stale one, so the old one stands.
      try { rmSync(tmp, { force: true }) } catch { /* nothing to clean */ }
      throw new Error(`personas: could not write ${overridesFile}: ${error.message}`)
    }
    try {
      renameSync(tmp, overridesFile)
    } catch (error) {
      try { rmSync(tmp, { force: true }) } catch { /* nothing to clean */ }
      throw new Error(`personas: could not replace ${overridesFile}: ${error.message}`)
    }
  }

  function readPersona (name) {
    const file = personaFile(dir, name)
    let raw
    try {
      raw = readFileSync(file, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error(`persona "${name}" has no file at ${file}`)
      throw new Error(`persona "${name}" could not be read at ${file}: ${error.message}`)
    }
    const doc = parseDocument(raw)
    const prompt = doc.body.trim()
    if (!prompt) {
      const hadFrontMatter = Object.keys(doc.meta).length > 0 || raw.trim().startsWith('---')
      throw new Error(hadFrontMatter
        ? `persona "${name}" has no prompt body: every non-front-matter line of ${file} is blank`
        : `persona "${name}" is empty: ${file} contains no text`)
    }
    if (doc.unterminated) log.warn?.(`personas: ${file} opens front matter with --- but never closes it; the whole file is used as the prompt`)
    if (doc.meta.name && doc.meta.name !== name) {
      // The file name is the identity that overrides.json stores, so a second, different name would leave
      // a mapping that points at nothing. Warn instead of honouring either one silently.
      log.warn?.(`personas: ${file} declares name "${doc.meta.name}" but the file name "${name}" is what overrides use`)
    }
    return {
      name,
      file,
      description: doc.meta.description ?? '',
      model: doc.meta.model || null,
      reasoningEffort: doc.meta.reasoningEffort || null,
      temperature: toNumber(doc.meta, 'temperature', file, log),
      prompt,
    }
  }

  function defaultName () {
    return overrides.default
  }

  loadOverrides()

  return {
    dir,
    isPersonaName,
    /** `compose` without extra state: exported here so callers can use one object for the whole pipeline. */
    compose,
    /** Metadata only. A `/personas` reply is read by whoever asked, and prompts are not echoed into chat logs. */
    list () {
      const entries = []
      let files
      try {
        files = readdirSync(dir, { withFileTypes: true })
      } catch (error) {
        log.warn?.(`personas: cannot read ${dir}: ${error.message}`)
        return entries
      }
      for (const entry of files) {
        if (!entry.isFile() || !entry.name.endsWith(PROMPT_EXT)) continue
        const stem = entry.name.slice(0, -PROMPT_EXT.length)
        if (!isPersonaName(stem)) {
          log.warn?.(`personas: ignored ${path.join(dir, entry.name)}: the file stem is not a usable persona name`)
          continue
        }
        try {
          const persona = readPersona(stem)
          entries.push({
            name: persona.name,
            description: persona.description,
            model: persona.model,
            reasoningEffort: persona.reasoningEffort,
            temperature: persona.temperature,
            file: persona.file,
            isDefault: stem === overrides.default,
          })
        } catch (error) {
          log.warn?.(`personas: ${error.message}`)
        }
      }
      return entries.sort((a, b) => a.name.localeCompare(b.name))
    },
    /** Read one persona now. Throws with the offending path so a bad file name is findable from QQ. */
    resolve (name) {
      return readPersona(name)
    },
    setDefault (name) {
      const persona = readPersona(name)
      overrides.default = persona.name
      saveOverrides()
      return persona.name
    },
    getDefault: defaultName,
    setForChat (chatKey, name) {
      const key = String(chatKey ?? '').trim()
      if (!key) throw new Error('personas: a chat key is required, for example group:123')
      const persona = readPersona(name)
      overrides.chats.set(key, persona.name)
      saveOverrides()
      return { chatKey: key, name: persona.name }
    },
    clearForChat (chatKey) {
      const key = String(chatKey ?? '').trim()
      if (!overrides.chats.delete(key)) return false
      saveOverrides()
      return true
    },
    /** The persona this chat should use (its override, else the default). null means "use config.systemPrompt". */
    personaFor (chatKey) {
      const key = String(chatKey ?? '').trim()
      const wanted = overrides.chats.get(key) || overrides.default
      if (!wanted) return null
      try {
        return readPersona(wanted)
      } catch (error) {
        log.warn?.(`personas: ${error.message}; this chat falls back to the configured systemPrompt`)
        return null
      }
    },
    /** The name this chat is pinned to, '' when it follows the default. For logs, not for sending. */
    nameForChat: chatKey => overrides.chats.get(String(chatKey ?? '').trim()) ?? '',
    stats () {
      let files = []
      try { files = readdirSync(dir) } catch { /* no directory yet: nothing to count */ }
      return { dir, personas: files.filter(name => name.endsWith(PROMPT_EXT)).length, default: overrides.default || null, chats: overrides.chats.size }
    },
  }
}

/**
 * Assemble the system prompt. Exactly two inputs, joined by a blank line: the persona body and whatever
 * capability note the caller already renders. `fallback` is the caller's config.systemPrompt, which is
 * what keeps a chat answering when the default persona file is gone.
 *
 * There is no third source of text here on purpose. Anything resembling an agent framework's own prompt
 * would be a privacy leak into a chat the bot does not own.
 */
export function compose (persona, { capabilityNote = '', fallback = '' } = {}) {
  const prompt = String(persona?.prompt ?? fallback ?? '').trim()
  const note = String(capabilityNote ?? '').trim()
  if (!note) return prompt
  return prompt ? `${prompt}\n\n${note}` : note
}
