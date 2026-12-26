// Turn a model's plain-text reply into OneBot 11 message segments, under a file whitelist.
//
// Why the whitelist matters: this text comes from a model that a stranger on QQ can steer. An unguarded
// `[image: D:\secrets\x.png]` would make the account upload a local file. Local paths are resolved and
// refused unless they sit under a configured media root; URLs are opt-in.
import path from 'node:path'
import { readdirSync, readFileSync } from 'node:fs'

// [image: ...] [face: 178] [sticker: thumbs-up] [at: 123456 | at: all] [reply]
// [voice: ...] [video: ...] [file: ...] use the standard OneBot 11 field names (file/url, file/name).
// Types beyond these are deliberately absent: the gateway's outbound switch is the authority, and nothing
// here emits a segment that switch does not accept.
const TOKEN = /\[(image|voice|video|file|face|sticker|at|reply)(?:[:=]\s*([^\]\n]*))?\]/gi
const URL_RE = /^https?:\/\/\S+$/i

function underRoots (target, roots) {
  const abs = path.resolve(target)
  return roots.some(root => {
    const base = path.resolve(root)
    return abs === base || abs.startsWith(base + path.sep)
  }) ? abs : null
}

/**
 * Load a sticker library. A directory of images works with no manifest (name = file stem); a
 * `stickers.json` next to it may add tags and aliases: [{ "file": "ok.gif", "name": "ok", "tags": ["yes"] }]
 */
export function loadStickers (dirs = []) {
  const library = new Map()
  for (const dir of dirs) {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    const manifest = []
    try { manifest.push(...JSON.parse(readFileSync(path.join(dir, 'stickers.json'), 'utf8'))) } catch { /* image stems are enough */ }
    for (const item of manifest) {
      if (!item?.file) continue
      library.set(String(item.name || path.basename(item.file, path.extname(item.file))).toLowerCase(), {
        file: path.join(dir, item.file),
        tags: (item.tags || []).map(String),
      })
    }
    for (const entry of entries) {
      if (!entry.isFile() || !/\.(png|jpe?g|gif|webp)$/i.test(entry.name)) continue
      const name = path.basename(entry.name, path.extname(entry.name)).toLowerCase()
      if (!library.has(name)) library.set(name, { file: path.join(dir, entry.name), tags: [] })
    }
  }
  return library
}

export function stickerNames (library) {
  return [...library.keys()].sort()
}

/**
 * Parse a reply into segments. Returns `{ segments, flags, rejected }`; `flags.reply` asks the caller to
 * prepend a reply segment once it knows the inbound message id, which this module cannot know.
 */
export function parseRichReply (text, { library = new Map(), mediaRoots = [], allowUrls = true } = {}) {
  const segments = []
  const rejected = []
  const flags = { reply: false }
  let cursor = 0

  const pushText = chunk => {
    const value = chunk.replace(/\s+\n/g, '\n').trim()
    if (value) segments.push({ type: 'text', data: { text: value } })
  }

  for (const match of String(text ?? '').matchAll(TOKEN)) {
    pushText(text.slice(cursor, match.index))
    cursor = match.index + match[0].length
    const kind = match[1].toLowerCase()
    const arg = String(match[2] ?? '').trim()

    if (kind === 'reply') flags.reply = true
    else if (kind === 'at') {
      if (arg.toLowerCase() === 'all') segments.push({ type: 'at', data: { qq: 'all' } })
      else if (/^\d{4,}$/.test(arg)) segments.push({ type: 'at', data: { qq: arg } })
      else rejected.push(`at:${arg || '(empty)'}`)
    }
    else if (kind === 'face') {
      if (/^\d{1,6}$/.test(arg)) segments.push({ type: 'face', data: { id: Number(arg) } })
      else rejected.push(`face:${arg || '(empty)'}`)
    }
    else if (kind === 'sticker') {
      const hit = library.get(arg.toLowerCase())
      if (hit) segments.push({ type: 'image', data: { file: hit.file } })
      else rejected.push(`sticker:${arg || '(empty)'}`)
    }
    else if (kind === 'image' || kind === 'voice' || kind === 'video' || kind === 'file') {
      const type = kind === 'voice' ? 'record' : kind
      if (URL_RE.test(arg)) {
        if (!allowUrls) { rejected.push(`${kind}:url-disabled`); continue }
        const name = kind === 'file' ? nameFromUrl(arg) : ''
        segments.push({ type, data: { url: arg, ...(name ? { name } : {}) } })
      } else {
        const safe = arg && underRoots(arg, mediaRoots)
        if (safe) segments.push({ type, data: { file: safe, ...(kind === 'file' ? { name: path.basename(safe) } : {}) } })
        else rejected.push(`${kind}:${arg ? 'path outside mediaRoots' : '(empty)'}`)
      }
    }
  }
  pushText(text.slice(cursor))
  return { segments, flags, rejected }
}

/** Render the media vocabulary into a system-prompt addendum, so the model knows what it may emit. */
function nameFromUrl (url) {
  try { return path.basename(new URL(url).pathname) || '' } catch { return '' }
}

/**
 * Describe what a non-text inbound message contains, so a photo or voice note becomes a conversation turn
 * instead of vanishing. The relay does not download or transcribe media; it says so plainly.
 */
export function summarizeInbound (message) {
  if (!Array.isArray(message)) return String(message ?? '').trim()
  const parts = []
  for (const segment of message) {
    const type = String(segment?.type ?? '')
    if (!type) continue
    if (type === 'text') {
      const text = String(segment?.data?.text ?? segment?.text ?? '').trim()
      if (text) parts.push(text)
    } else if (type === 'image') {
      parts.push('[user sent an image; the relay does not read image content]')
    } else if (type === 'record') {
      parts.push('[user sent a voice message; the relay does not transcribe it]')
    } else if (type === 'video') {
      parts.push('[user sent a video]')
    } else if (type === 'file') {
      const name = String(segment?.data?.name ?? '').trim()
      parts.push(name ? `[user sent a file: ${name}]` : '[user sent a file]')
    } else {
      parts.push(`[user sent a ${type} message]`)
    }
  }
  return parts.join('\n').trim()
}

export function formatCapabilityNote ({ library, allowUrls, mediaRoots, faces = true, quotes = true }) {
  const names = stickerNames(library)
  const lines = ['You may emit these directives inside your reply:']
  // Both of these used to be promised unconditionally. Satori declares quote:false, so telling the model
  // to emit [reply] there produced a directive fitToCapabilities would warn about and drop.
  if (quotes) lines.push('- [reply] quote the message you are answering')
  lines.push('- [at: <qq number>] or [at: all] mention')
  // The face line used to be unconditional, which promised the model a directive the active platform
  // might drop. It is now gated on the same claim fitToCapabilities enforces.
  if (faces) lines.push('- [face: <id>] a built-in QQ face')
  if (names.length) lines.push(`- [sticker: <name>] one of: ${names.join(', ')}`)
  if (mediaRoots.length) lines.push('- [image: <file>] an image, [voice: <file>] a voice note, [video: <file>], [file: <file>] a file')
  if (allowUrls) lines.push('- [image: <http(s) url>] an image by URL')
  return lines.join('\n')
}
