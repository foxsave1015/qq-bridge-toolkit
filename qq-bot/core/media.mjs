// Sticker library: indexing, lexical lookup and model-assisted tagging.
//
// This is the "understanding" half of qq-bot/outbound.mjs. outbound.mjs already answers `[sticker: ok]`
// by looking a name up in a directory of images plus an optional `stickers.json` manifest; it never opens
// a model. Here the same manifest format is extended with tags, aliases and a content hash so a caption
// model can fill the gaps, and so the same bytes are never sent to a model twice.
//
// Two rules this module never bends:
//   - Every path it reads, writes or hands back is confined to the directories it was given, using the
//     same underRoots test as outbound.mjs. There is exactly one such test here (`underRoots` below), and
//     vision.mjs / speech.mjs import it instead of writing their own whitelist.
//   - Everything it produces for the outside world is a normalized part from core/bus.mjs
//     (`{ kind: 'sticker' | 'image', file }`). It has no idea what a QQ upload looks like on the wire and
//     does not guess.
import path from 'node:path'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { PART_KINDS } from './bus.mjs'

export const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i
export const DEFAULT_MANIFEST = 'stickers.json'

// A caption model describing one sticker is a small, bounded job; anything larger is a mistake (or a
// photo dump) and reading it into memory to hash it is the kind of surprise this module should not have.
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_IMAGES = 2000

/**
 * The single whitelist test shared by media, vision and speech. Same rule as `underRoots` in
 * qq-bot/outbound.mjs: resolve first, then require the result to sit under a root. Resolving before the
 * prefix comparison is what kills `../../` - and an empty root list admits nothing, which is the
 * fail-closed default the relay already uses for `[image: ...]` directives.
 */
export function underRoots (target, roots = []) {
  if (target === null || target === undefined || String(target).trim() === '') return null
  const abs = path.resolve(String(target))
  const matched = (roots ?? []).some(root => {
    if (root === null || root === undefined || String(root).trim() === '') return false
    const base = path.resolve(String(root))
    return abs === base || abs.startsWith(base + path.sep)
  })
  return matched ? abs : null
}

/**
 * Split text into matchable tokens. Latin words of two or more characters, plus CJK single characters and
 * adjacent pairs: a Chinese query such as "开心" has to hit a description like "一只开心大笑的柴犬", and a
 * whole-word dictionary would either miss it or need one per language. CJK runs are emitted as both unigrams
 * and bigrams so single-character queries still work.
 */
export function textTokens (value) {
  const text = String(value ?? '').normalize('NFKC').toLowerCase()
  const tokens = new Set()
  for (const match of text.matchAll(/[a-z0-9]{2,}/g)) tokens.add(match[0])
  let run = []
  const flush = () => {
    for (let i = 0; i < run.length; i += 1) {
      tokens.add(run[i])
      if (i + 1 < run.length) tokens.add(run[i] + run[i + 1])
    }
    run = []
  }
  for (const ch of text) {
    if (/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/.test(ch)) run.push(ch)
    else flush()
  }
  flush()
  return tokens
}

/** sha256 over the file bytes, first 12 hex digits: enough to spot identical content, short enough to read. */
export function hashFile (file, { maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const stat = statSync(file)
  if (!stat.isFile()) return null
  if (stat.size > maxBytes) {
    const error = new Error(`${path.basename(file)} is ${stat.size} bytes, over the ${maxBytes} byte cap`)
    error.code = 'OVER_SIZE'
    throw error
  }
  return createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 12)
}

function asStringList (value) {
  if (Array.isArray(value)) return value.map(item => String(item).trim()).filter(Boolean)
  if (value === null || value === undefined || value === '') return []
  return String(value).split(/[,，;；\s]+/).map(item => item.trim()).filter(Boolean)
}

/**
 * captionFn may answer with a sentence or with an object. Both are legitimate: a plain text/vision model
 * returns prose, a prompted one returns `{ name, tags }`. Normalizing here keeps every caller honest about
 * what the manifest looks like.
 */
function normalizeCaption (caption) {
  if (caption === null || caption === undefined) return null
  if (typeof caption === 'string') {
    const description = caption.trim().replace(/\s+/g, ' ').slice(0, 240)
    return description ? { description } : null
  }
  if (typeof caption !== 'object') return null
  const out = {}
  const description = String(caption.description ?? caption.caption ?? caption.text ?? '').trim().replace(/\s+/g, ' ')
  if (description) out.description = description.slice(0, 240)
  const name = String(caption.name ?? caption.title ?? '').trim().replace(/[\r\n[\]]/g, ' ').slice(0, 40)
  if (name) out.name = name
  const tags = asStringList(caption.tags ?? caption.keywords)
  if (tags.length) out.tags = tags.slice(0, 12)
  const alias = asStringList(caption.alias ?? caption.aliases)
  if (alias.length) out.alias = alias.slice(0, 12)
  return Object.keys(out).length ? out : null
}

/**
 * Serialize one entry back to manifest form. Fields this module does not know about are copied first, so an
 * operator's extra keys survive a rewrite; empty fields are dropped to keep the file readable in git.
 */
function manifestRecord (entry) {
  const known = new Set(['file', 'name', 'tags', 'alias', 'hash', 'description', 'tagged'])
  const record = {}
  for (const [key, value] of Object.entries(entry.raw ?? {})) if (!known.has(key) && value !== undefined) record[key] = value
  record.file = entry.rel
  if (entry.name) record.name = entry.name
  if (entry.tags?.length) record.tags = entry.tags
  if (entry.alias?.length) record.alias = entry.alias
  if (entry.hash) record.hash = entry.hash
  if (entry.description) record.description = entry.description
  if (entry.tagged) record.tagged = entry.tagged
  return record
}

/**
 * @param dirs - sticker directories to index; also the only place this module may read or write.
 * @param captionFn - injected `(imagePath) => string | { name, tags, alias, description }`. Absent means
 *        no tagging is ever attempted, which is what a relay with no vision model should get.
 * @param log - core/log.mjs logger, or anything with info/warn/debug.
 */
export function createStickerLibrary ({
  dirs = [],
  captionFn = null,
  log = console,
  manifestName = DEFAULT_MANIFEST,
  maxImages = DEFAULT_MAX_IMAGES,
  maxBytes = DEFAULT_MAX_BYTES,
  autoTag = true,
} = {}) {
  const roots = [...new Set((dirs ?? []).map(dir => path.resolve(String(dir))).filter(Boolean))]
  const manifestPath = dir => path.join(dir, manifestName)
  const entries = []
  // Content hash -> manifest record, across every directory. Copying the same image into a second album
  // must not pay for a second model call, and the hash (not the filename) is the identity of a sticker.
  const registered = new Map()
  const stats = { files: 0, scanned: false, captionCalls: 0, captionFailures: 0, reused: 0, edited: 0, skipped: 0, written: 0 }

  function readManifest (dir) {
    try {
      const parsed = JSON.parse(readFileSync(manifestPath(dir), 'utf8'))
      return Array.isArray(parsed) ? parsed : []
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) log.warn?.(`stickers: cannot read ${manifestPath(dir)}: ${error.message}`)
      return []
    }
  }

  // Replace, not append: a half-written manifest would silently lose every other sticker.
  function writeManifest (dir, records) {
    const file = manifestPath(dir)
    const tmp = `${file}.${process.pid}.tmp`
    mkdirSync(dir, { recursive: true })
    writeFileSync(tmp, `${JSON.stringify(records, null, 2)}\n`, 'utf8')
    try {
      renameSync(tmp, file)
      stats.written += 1
    } catch (error) {
      try { rmSync(tmp, { force: true }) } catch { /* nothing to clean */ }
      throw error
    }
  }

  /**
   * Serialize every directory from the live index. A manifest is only rewritten when its rendered form
   * actually changed, so an unchanged library stays byte-identical across restarts (and a git diff means
   * something real happened). Records whose file is gone fall out here rather than lingering forever.
   */
  function writeManifests (previous) {
    for (const dir of roots) {
      const next = entries.filter(entry => entry.dir === dir).map(manifestRecord)
      const before = previous.get(dir) ?? []
      if (!next.length && !before.length) continue
      const rendered = `${JSON.stringify(next, null, 2)}\n`
      let current = null
      try { current = readFileSync(manifestPath(dir), 'utf8') } catch { /* no manifest yet */ }
      if (current === rendered) continue
      const dropped = before.length - next.length
      if (dropped > 0) log.info?.(`stickers: dropping ${dropped} manifest record(s) with no matching image in ${dir}`)
      try { writeManifest(dir, next) } catch (error) { log.error?.(`stickers: could not write ${manifestPath(dir)}: ${error.message}`) }
    }
  }

  function indexEntry (entry) {
    entry.tokens = {
      name: textTokens(entry.name),
      alias: textTokens((entry.alias ?? []).join(' ')),
      tags: textTokens((entry.tags ?? []).join(' ')),
      description: textTokens(entry.description ?? ''),
    }
    return entry
  }

  /** Manifest record for this file, matched on the relative path this library owns. */
  function findRecord (list, dir, rel) {
    const wanted = rel.toLowerCase()
    return list.find(item => item?.file && String(item.file).toLowerCase() === wanted) ?? list.find(item => {
      if (!item?.file) return false
      const name = path.basename(String(item.file), path.extname(String(item.file))).toLowerCase()
      return name === path.basename(wanted, path.extname(wanted)) && underRoots(path.join(dir, item.file), [dir]) === path.resolve(dir, rel)
    }) ?? null
  }

  /**
   * Scan the directories and, when a captionFn is configured, tag whatever is new.
   * Returns the scan stats so a caller can log "indexed 40, tagged 3".
   */
  async function refresh ({ tag = autoTag } = {}) {
    entries.length = 0
    registered.clear()
    const pending = []
    const previous = new Map()

    for (const dir of roots) {
      const manifest = readManifest(dir)
      previous.set(dir, manifest)
      for (const item of manifest) {
        if (item?.hash) registered.set(String(item.hash), item)
      }
      let items
      try { items = readdirSync(dir, { withFileTypes: true }) } catch { continue }
      const records = manifest
      for (const item of items) {
        if (!item.isFile() || !IMAGE_EXT.test(item.name)) continue
        if (entries.length >= maxImages) { log.warn?.(`stickers: ${dir} hit the ${maxImages} image cap, the rest were skipped`); break }
        const abs = underRoots(path.join(dir, item.name), [dir])
        if (!abs) { stats.skipped += 1; continue }
        let hash = null
        try { hash = hashFile(abs, { maxBytes }) } catch (error) {
          log.warn?.(`stickers: ${error.message}`)
          stats.skipped += 1
          continue
        }
        const rel = path.relative(dir, abs)
        const existing = findRecord(records, dir, rel)
        const entry = {
          dir,
          rel,
          file: abs,
          name: String(existing?.name ?? path.basename(rel, path.extname(rel))),
          tags: asStringList(existing?.tags),
          alias: asStringList(existing?.alias),
          description: String(existing?.description ?? '').trim(),
          hash,
          // Anything not written by this module is treated as hand-edited, and hand-edited fields are
          // never overwritten without `force`.
          tagged: existing?.tagged === 'auto' ? 'auto' : (existing?.name || existing?.tags?.length || existing?.description ? 'manual' : ''),
          raw: existing ?? {},
        }
        // Same bytes, already described somewhere else: copy the description, do not spend a model call.
        const known = hash ? registered.get(hash) : null
        if (known && (known.description || known.tags?.length || known.name)) {
          const from = normalizeCaption(known) ?? {}
          if (!entry.description && from.description) entry.description = from.description
          if (!entry.tags.length && from.tags) entry.tags = from.tags
          if (!entry.alias.length && from.alias) entry.alias = from.alias
          if (entry.tagged === 'auto') {
            entry.name = from.name ?? entry.name
          }
          stats.reused += 1
        }
        indexEntry(entry)
        entries.push(entry)
        stats.files += 1
        if (tag && captionFn && entry.tagged !== 'manual' && (!entry.description || !entry.tags.length)) pending.push(entry)
        else if (entry.tagged === 'manual') stats.edited += 1
      }
    }

    stats.scanned = true
    for (const entry of pending) await tagOne(entry.file, { force: false, knownHash: entry.hash })
    writeManifests(previous)
    return stats
  }

  /**
   * Ask the model about one image and merge the answer into the manifest.
   * `force` is the only way to overwrite fields an operator edited by hand.
   */
  async function tagOne (imagePath, { force = false, knownHash } = {}) {
    const file = underRoots(imagePath, roots)
    if (!file) return { ok: false, changed: false, reason: 'path is outside the sticker directories', file: String(imagePath) }
    if (!IMAGE_EXT.test(file)) return { ok: false, changed: false, reason: 'not an image this library indexes', file }
    if (typeof captionFn !== 'function') return { ok: false, changed: false, reason: 'no captionFn configured, tagging is unavailable', file }

    let hash = knownHash
    if (!hash) {
      try { hash = hashFile(file, { maxBytes }) } catch (error) { return { ok: false, changed: false, reason: error.message, file } }
    }
    const dir = roots.find(root => underRoots(file, [root]))
    const records = readManifest(dir)
    const existing = findRecord(records, dir, path.relative(dir, file))
    const entry = entries.find(item => item.file === file)

    // A file already described under this exact hash is done. This is what keeps a restart, a re-index or
    // a copy of the same image from calling the model again.
    const registeredRecord = registered.get(hash)
    if (!force && hash && registeredRecord && (registeredRecord.description || registeredRecord.tags?.length)) {
      if (entry) { Object.assign(entry, { hash, description: entry.description || String(registeredRecord.description ?? '') }) }
      return { ok: true, changed: false, reason: 'already tagged for this content hash', file, hash }
    }
    if (!force && existing && existing.tagged !== 'auto' && existing.hash === hash && (existing.name || existing.description)) {
      return { ok: true, changed: false, reason: 'hand-edited record kept, use force to re-tag', file, hash }
    }

    let caption = null
    try {
      stats.captionCalls += 1
      caption = normalizeCaption(await captionFn(file))
    } catch (error) {
      stats.captionFailures += 1
      log.warn?.(`stickers: caption failed for ${path.basename(file)}: ${error.message}`)
      return { ok: false, changed: false, reason: `caption failed: ${error.message}`, file, hash }
    }
    if (!caption) return { ok: false, changed: false, reason: 'caption model returned nothing usable', file, hash }

    const merged = {
      ...(entry ?? {}),
      dir,
      rel: path.relative(dir, file),
      file,
      hash,
      tags: asStringList(existing?.tags),
      alias: asStringList(existing?.alias),
      description: String(existing?.description ?? '').trim(),
      name: String(existing?.name ?? ''),
    }
    if (force || !merged.name) merged.name = caption.name || merged.name || path.basename(merged.rel, path.extname(merged.rel))
    if (!merged.name) merged.name = path.basename(merged.rel, path.extname(merged.rel))
    if (force || !merged.tags.length) merged.tags = caption.tags ?? merged.tags
    if (force || !merged.alias.length) merged.alias = caption.alias ?? merged.alias
    if (force || !merged.description) merged.description = caption.description ?? merged.description
    // Only fields we wrote may be rewritten by us later; a record an operator touched stays untouched.
    merged.tagged = (force || !existing || existing.tagged === 'auto') ? 'auto' : 'manual'
    indexEntry(merged)
    if (entry) Object.assign(entry, merged)
    else entries.push(merged)
    if (hash) registered.set(hash, manifestRecord(merged))
    stats.files = entries.length

    const next = records.slice()
    const record = manifestRecord(merged)
    if (existing) next[next.indexOf(existing)] = record
    else next.push(record)
    try { writeManifest(dir, next) } catch (error) { return { ok: false, changed: true, reason: `wrote nothing: ${error.message}`, file, hash } }
    return { ok: true, changed: true, file, hash, entry: publicEntry(merged), part: toPart(merged) }
  }

  function publicEntry (entry) {
    return {
      name: entry.name,
      file: entry.file,
      rel: entry.rel,
      tags: [...(entry.tags ?? [])],
      alias: [...(entry.alias ?? [])],
      hash: entry.hash,
      description: entry.description ?? '',
      tagged: entry.tagged || '',
    }
  }

  /** A normalized outgoing part, using only the core vocabulary. */
  function toPart (entry) {
    const part = { kind: 'sticker', file: entry.file }
    if (!PART_KINDS.includes(part.kind)) throw new Error(`media: ${part.kind} is not a core part kind`)
    if (!underRoots(part.file, roots)) throw new Error(`media: refusing to emit ${part.file}, outside the sticker directories`)
    return part
  }

  function score (entry, query) {
    const qTokens = textTokens(query)
    const needle = String(query ?? '').trim().toLowerCase()
    let total = 0
    for (const [field, weight] of [['name', 8], ['alias', 6], ['tags', 5], ['description', 2]]) {
      const set = entry.tokens?.[field] ?? textTokens(entry[field] ?? '')
      let hits = 0
      for (const token of qTokens) if (set.has(token)) hits += 1
      if (hits) total += weight * Math.min(hits, 4)
    }
    if (needle) {
      const name = (entry.name ?? '').toLowerCase()
      if (name === needle) total += 40
      else if (name.includes(needle)) total += 12
      if ((entry.alias ?? []).some(item => String(item).toLowerCase().includes(needle))) total += 10
      if ((entry.tags ?? []).some(item => String(item).toLowerCase().includes(needle))) total += 8
      if ((entry.description ?? '').toLowerCase().includes(needle)) total += 6
    }
    return total
  }

  /** Rank the library against a query. Nothing matched, nothing returned: no fallback guessing. */
  function find (query, { limit = 5, minScore = 1 } = {}) {
    // No implicit indexing: refresh() is async and belongs to the caller (the relay does it at start-up).
    if (!stats.scanned) log.warn?.('stickers: find() called before refresh(), returning nothing')
    const needle = String(query ?? '').trim()
    if (!needle) return []
    return entries
      .map(entry => ({ entry, score: score(entry, needle) }))
      .filter(hit => hit.score >= minScore)
      .sort((a, b) => b.score - a.score || String(a.entry.name).localeCompare(String(b.entry.name)))
      .slice(0, Math.max(1, limit))
      .map(hit => ({ ...publicEntry(hit.entry), score: hit.score, part: toPart(hit.entry) }))
  }

  /**
   * Pick stickers that fit a stretch of text (a model reply, a caption, a search box). Returns normalized
   * parts, which is all the outbound pipeline needs.
   */
  function suggest (text, limit = 3, { minScore = 4 } = {}) {
    const haystack = String(text ?? '').trim()
    if (!haystack) return []
    const phrases = [haystack, ...haystack.split(/[\s,，.。;；!！?？\n]+/)].filter(phrase => phrase.length > 1)
    const seen = new Set()
    const picked = []
    for (const phrase of phrases) {
      for (const hit of find(phrase, { limit, minScore })) {
        if (seen.has(hit.file)) continue
        seen.add(hit.file)
        picked.push(hit.part)
        if (picked.length >= Math.max(1, limit)) return picked
      }
    }
    return picked
  }

  function names () {
    return entries.map(entry => entry.name).sort((a, b) => String(a).localeCompare(String(b)))
  }

  /** Resolve a `[sticker: <name>]` argument into a part, the way outbound.mjs does, but hash-aware. */
  function resolve (name) {
    const wanted = String(name ?? '').trim().toLowerCase()
    if (!wanted) return null
    const entry = entries.find(item => String(item.name).toLowerCase() === wanted)
      ?? entries.find(item => (item.alias ?? []).some(alias => String(alias).toLowerCase() === wanted))
    return entry ? toPart(entry) : null
  }

  return {
    dirs: roots,
    refresh,
    tag: tagOne,
    find,
    suggest,
    resolve,
    names,
    entries: () => entries.map(publicEntry),
    stats: () => ({ ...stats, dirs: roots.length }),
    toPart,
  }
}
