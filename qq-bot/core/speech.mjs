// Text-to-speech and speech-to-text behind one small provider abstraction.
//
// Nothing here knows what a QQ voice note is. TTS writes a file inside the media roots and hands back
// `{ kind: 'voice', file }`; ASR takes a `{ file }` or `{ url }` and hands back text. Both shapes are core
// vocabulary from core/bus.mjs, so the adapter decides whether it can carry them.
//
// Provider types are deliberately few and generic:
//   'openai' - an OpenAI-compatible endpoint: POST /audio/speech (binary body in, audio bytes out) and
//              POST /audio/transcriptions (multipart, field `file`).
//   'http'   - a plain JSON POST for self-hosted gateways. Request `{ text, voice, model, format }`;
//              response either `{ url }`, `{ audio | b64 | base64 | data }`, or raw audio bytes.
//   'none'   - not configured. Not one byte leaves the process.
// Which real services actually speak these shapes is unverified: the tests run against a fake fetch, and no
// provider was called for real.
//
// Guardrails, because speech is an outbound capability with an obvious abuse path:
//   - TTS only runs for text the bot itself wrote (`forOutbound: true`), never for a string a stranger sent.
//   - Input length is capped before any request.
//   - Files are written under the media roots, using the same underRoots test as media.mjs, and generated
//     names are sanitized so a voice or model string can never steer the path.
//   - Error text names host + path only, never the key and never a signed query string.
import path from 'node:path'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { PART_KINDS } from './bus.mjs'
import { underRoots } from './media.mjs'
import { endpointLabel } from './vision.mjs'
import { resolveApiKey } from '../llm.mjs'

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_TTS_CHARS = 500
const DEFAULT_MAX_AUDIO_BYTES = 16 * 1024 * 1024
const PROVIDER_TYPES = ['openai', 'http', 'none']

// Extension per OpenAI `response_format`; anything unknown falls back to the requested name so a
// self-hosted server that answers `mp3` when asked for `opus` still gets a loadable file.
const FORMAT_EXT = { mp3: 'mp3', opus: 'opus', aac: 'aac', wav: 'wav', flac: 'flac', pcm: 'pcm' }
const AUDIO_MIME = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm',
  '.amr': 'audio/amr',
}

/** Only ever a small safe slug: voice/model/format come from config, but config is still not trusted here. */
function slug (value, fallback = 'default') {
  const cleaned = String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned.slice(0, 32) || fallback
}

function audioMime (file) {
  return AUDIO_MIME[path.extname(String(file)).toLowerCase()] ?? 'application/octet-stream'
}

export function providerType (provider) {
  const type = String(provider?.type ?? (provider?.baseURL ? 'openai' : 'none')).toLowerCase()
  return PROVIDER_TYPES.includes(type) ? type : 'none'
}

export function speechConfigured (provider) {
  const type = providerType(provider)
  if (type === 'none') return false
  if (type === 'openai') return Boolean(provider.baseURL && provider.model)
  return Boolean(provider.baseURL || provider.url)
}

/** Read the tts / asr sections out of a relay config, with the defaults applied in one place. */
export function resolveSpeechConfig (config = {}) {
  const tts = { timeoutMs: DEFAULT_TIMEOUT_MS, maxChars: DEFAULT_MAX_TTS_CHARS, responseFormat: 'mp3', ...config.tts }
  const asr = { timeoutMs: DEFAULT_TIMEOUT_MS, maxBytes: DEFAULT_MAX_AUDIO_BYTES, ...config.asr }
  return {
    tts,
    asr,
    mediaRoots: config.mediaRoots ?? [],
    speechOutDir: tts.outDir ? String(tts.outDir) : '',
  }
}

/**
 * @param tts / asr - provider objects, see the header.
 * @param mediaRoots - where generated audio may be written; also where ASR input files must live.
 * @param outDir - sub-directory for TTS output, must itself sit under a media root.
 */
export function createSpeech ({ tts, asr, mediaRoots = [], outDir = '', log = console, fetchImpl = globalThis.fetch } = {}) {
  const roots = (mediaRoots ?? []).map(root => path.resolve(String(root))).filter(Boolean)
  const stats = { ttsRequests: 0, asrRequests: 0, ttsCached: 0, refused: 0, errors: 0 }

  /** Strip anything that looks like a credential out of a provider body before it reaches a message. */
  function sanitize (value, limit = 200) {
    return String(value ?? '')
      .replace(/[?&](X-Amz-[A-Za-z-]*|sig|signature|token|key|access_key|api_key)[^&\s"']*/gi, '?redacted')
      .slice(0, limit)
  }

  async function post (url, init, timeoutMs) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? DEFAULT_TIMEOUT_MS)
    try {
      // No content-type for a FormData body: fetch has to add the multipart boundary itself.
      return await fetchImpl(url, { ...init, signal: controller.signal })
    } finally {
      clearTimeout(timer)
    }
  }

  /** Deterministic, sanitized name: the same text + voice + model reuses one file instead of littering. */
  function targetFile (text, provider, format) {
    const requested = provider?.outDir ? String(provider.outDir) : outDir
    const dir = requested ? path.resolve(requested) : path.join(roots[0] ?? '', 'tts')
    const abs = underRoots(dir, roots)
    if (!abs) return null
    const digest = createHash('sha256').update(`${text}\u0000${provider.model ?? ''}\u0000${provider.voice ?? ''}\u0000${format}`).digest('hex').slice(0, 12)
    return path.join(abs, `tts-${slug(provider.voice)}-${slug(provider.model)}-${digest}.${FORMAT_EXT[format] ?? slug(format, 'audio')}`)
  }

  function voicePart (fields) {
    const part = { kind: 'voice', ...fields }
    if (!PART_KINDS.includes(part.kind)) throw new Error(`speech: ${part.kind} is not a core part kind`)
    if (part.file && !underRoots(part.file, roots)) throw new Error(`speech: refusing to emit ${part.file}, outside the media roots`)
    return part
  }

  /**
   * Speech synthesis for bot-authored text only.
   * @param options.forOutbound - must be literally true. The relay sets it on its own reply; an inbound
   *        string from a chat never sets it, so untrusted input is never shipped to a TTS provider.
   */
  async function synthesize (text, { forOutbound = false, voice, format, dir } = {}) {
    // A relay with no tts section passes undefined; normalizing here is what keeps "not configured" a quiet
    // `{ available: false }` instead of a TypeError in the middle of a conversation.
    const provider = { ...(tts ?? {}), ...(dir ? { outDir: dir } : {}) }
    const type = providerType(provider)
    const endpoint = type === 'http' ? endpointLabel(provider.url || provider.baseURL) : endpointLabel(provider.baseURL)
    const value = String(text ?? '').trim()

    if (type === 'none' || !speechConfigured(provider)) {
      return { available: false, reason: 'tts is not configured (set tts.type, tts.baseURL and tts.model)', endpoint }
    }
    if (forOutbound !== true) {
      stats.refused += 1
      log.warn?.('speech: refused to synthesize text that the bot did not write (forOutbound is not true)')
      return { available: false, reason: 'refusing to speak text the bot did not author', endpoint }
    }
    if (!value) {
      stats.refused += 1
      return { available: false, reason: 'nothing to synthesize: empty text', endpoint }
    }
    const maxChars = provider.maxChars ?? DEFAULT_MAX_TTS_CHARS
    if (value.length > maxChars) {
      stats.refused += 1
      return { available: false, reason: `text is ${value.length} characters, over the ${maxChars} cap`, endpoint }
    }

    const wantedFormat = provider.responseFormat ?? format ?? 'mp3'
    const file = targetFile(value, provider, wantedFormat)
    if (!file) {
      return { available: false, reason: 'mediaRoots is empty or the TTS output directory sits outside it', endpoint }
    }
    if (existsSync(file)) {
      stats.ttsCached += 1
      return { available: true, cached: true, part: voicePart({ file }), file, endpoint }
    }

    const body = {
      model: provider.model,
      voice: voice ?? provider.voice ?? 'alloy',
      input: value,
      response_format: wantedFormat,
      ...(provider.speed !== undefined ? { speed: provider.speed } : {}),
      ...(provider.extraBody ?? {}),
    }

    try {
      stats.ttsRequests += 1
      let bytes = null
      let url = null
      if (type === 'openai') {
        const response = await post(`${String(provider.baseURL).replace(/\/+$/, '')}/audio/speech`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(resolveApiKey(provider) ? { authorization: `Bearer ${resolveApiKey(provider)}` } : {}) },
          body: JSON.stringify(body),
        }, provider.timeoutMs)
        if (!response.ok) {
          const detail = sanitize(await response.text().catch(() => ''))
          stats.errors += 1
          return { available: false, reason: `${endpoint}: http ${response.status} ${detail || '(no body)'}`, endpoint }
        }
        bytes = Buffer.from(await response.arrayBuffer())
      } else {
        const response = await post(String(provider.url || `${String(provider.baseURL).replace(/\/+$/, '')}/tts`), {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(resolveApiKey(provider) ? { authorization: `Bearer ${resolveApiKey(provider)}` } : {}) },
          body: JSON.stringify({ text: value, voice: body.voice, model: body.model, format: wantedFormat, ...(provider.extraBody ?? {}) }),
        }, provider.timeoutMs)
        if (!response.ok) {
          const detail = sanitize(await response.text().catch(() => ''))
          stats.errors += 1
          return { available: false, reason: `${endpoint}: http ${response.status} ${detail || '(no body)'}`, endpoint }
        }
        const contentType = String(response.headers?.get?.('content-type') ?? response.headers?.['content-type'] ?? '')
        if (/^audio\//i.test(contentType) || /application\/(octet-stream)/i.test(contentType)) {
          bytes = Buffer.from(await response.arrayBuffer())
        } else {
          const json = await response.json().catch(() => null)
          // `url` stays a url: the adapter decides whether mediaUrl is a capability it can honour.
          if (json?.url) url = String(json.url)
          else {
            const encoded = json?.audio ?? json?.b64 ?? json?.base64 ?? json?.data
            if (typeof encoded === 'string' && encoded) bytes = Buffer.from(encoded, 'base64')
          }
        }
        if (!bytes && !url) {
          stats.errors += 1
          return { available: false, reason: `${endpoint}: no audio in the response (expected url, base64 audio, or raw audio bytes)`, endpoint }
        }
        if (url && !/^https?:\/\//i.test(url)) {
          stats.errors += 1
          return { available: false, reason: `${endpoint}: response url must be http(s)`, endpoint }
        }
        if (url) {
          return { available: true, part: voicePart({ url }), url, endpoint }
        }
      }

      if (!bytes?.length) {
        stats.errors += 1
        return { available: false, reason: `${endpoint}: empty audio body`, endpoint }
      }
      if (bytes.length > (provider.maxBytes ?? 32 * 1024 * 1024)) {
        stats.errors += 1
        return { available: false, reason: `${endpoint}: ${bytes.length} bytes of audio, over the cap`, endpoint }
      }
      const safe = underRoots(file, roots)
      if (!safe) return { available: false, reason: 'refusing to write outside the media roots', endpoint }
      mkdirSync(path.dirname(safe), { recursive: true })
      writeFileSync(safe, bytes)
      log.info?.(`speech: wrote ${path.basename(safe)} (${bytes.length} bytes) via ${endpoint}`)
      return { available: true, cached: false, part: voicePart({ file: safe }), file: safe, bytes: bytes.length, endpoint }
    } catch (error) {
      stats.errors += 1
      if (error?.name === 'AbortError') return { available: false, reason: `${endpoint}: timed out after ${provider.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms (not retried)`, endpoint }
      return { available: false, reason: `${endpoint}: ${error?.cause?.code ?? sanitize(error?.message) ?? 'request failed'}`, endpoint }
    }
  }

  /**
   * Speech recognition. An audio file is only read when it sits under the media roots; a url is passed
   * through as the provider's `url` field.
   */
  async function transcribe (target = {}, { provider = asr, language } = {}) {
    provider = provider ?? {}
    const type = providerType(provider)
    const endpoint = endpointLabel(provider.baseURL)
    if (type === 'none' || !speechConfigured(provider)) {
      return { available: false, reason: 'asr is not configured (set asr.type, asr.baseURL and asr.model)', endpoint }
    }

    const file = typeof target.file === 'string' && target.file.trim() ? underRoots(target.file, roots) : null
    if (target.file && !file) return { available: false, reason: 'audio path is outside the configured media roots', endpoint }
    const url = typeof target.url === 'string' && target.url.trim() ? target.url : ''
    if (!file && !url) return { available: false, reason: 'nothing to transcribe: pass { file } or { url }', endpoint }

    let stat = null
    let bytes = null
    if (file) {
      stat = statSync(file)
      if (!stat.isFile()) return { available: false, reason: 'not a regular file', endpoint }
      if (stat.size > (provider.maxBytes ?? DEFAULT_MAX_AUDIO_BYTES)) {
        return { available: false, reason: `${path.basename(file)} is ${stat.size} bytes, over the ${provider.maxBytes ?? DEFAULT_MAX_AUDIO_BYTES} byte cap`, endpoint }
      }
      bytes = readFileSync(file)
    }

    try {
      stats.asrRequests += 1
      if (type === 'http') {
        const response = await post(String(provider.url || `${String(provider.baseURL).replace(/\/+$/, '')}/asr`), {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(resolveApiKey(provider) ? { authorization: `Bearer ${resolveApiKey(provider)}` } : {}) },
          body: JSON.stringify({ url, model: provider.model, language: language ?? provider.language, ...(provider.extraBody ?? {}) }),
        }, provider.timeoutMs)
        const json = await response.json().catch(() => null)
        if (!response.ok) {
          stats.errors += 1
          return { available: false, reason: `${endpoint}: http ${response.status} ${sanitize(JSON.stringify(json)) || '(no body)'}`, endpoint }
        }
        const text = String(json?.text ?? json?.transcript ?? '').trim()
        if (!text) return { available: false, reason: `${endpoint}: empty transcript`, endpoint }
        return { available: true, text, endpoint }
      }

      // OpenAI-compatible: multipart/form-data, field `file` for the audio, `model` for the engine.
      // A url instead of a local file goes out as the `url` field; whether a given provider accepts that
      // field is unverified here (no real service was called), but it never sends an out-of-root path.
      const form = new FormData()
      if (bytes) form.append('file', new Blob([bytes], { type: audioMime(file) }), path.basename(file))
      else form.append('url', url)
      form.append('model', String(provider.model))
      if (language ?? provider.language) form.append('language', String(language ?? provider.language))
      if (provider.prompt) form.append('prompt', String(provider.prompt))
      const response = await post(`${String(provider.baseURL).replace(/\/+$/, '')}/audio/transcriptions`, {
        method: 'POST',
        headers: resolveApiKey(provider) ? { authorization: `Bearer ${resolveApiKey(provider)}` } : {},
        body: form,
      }, provider.timeoutMs)
      const json = await response.json().catch(() => null)
      if (!response.ok) {
        stats.errors += 1
        return { available: false, reason: `${endpoint}: http ${response.status} ${sanitize(JSON.stringify(json)) || '(no body)'}`, endpoint }
      }
      const text = String(json?.text ?? '').trim()
      if (!text) return { available: false, reason: `${endpoint}: empty transcript`, endpoint }
      return { available: true, text, endpoint, usage: json?.usage ?? null }
    } catch (error) {
      stats.errors += 1
      if (error?.name === 'AbortError') return { available: false, reason: `${endpoint}: timed out after ${provider.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms (not retried)`, endpoint }
      return { available: false, reason: `${endpoint}: ${error?.cause?.code ?? sanitize(error?.message) ?? 'request failed'}`, endpoint }
    }
  }

  return {
    ttsConfigured: () => speechConfigured(tts),
    asrConfigured: () => speechConfigured(asr),
    providerType: type => providerType(type ?? tts),
    synthesize,
    transcribe,
    /** Where TTS output would land for this text, without touching the network. Handy for `/status`. */
    voiceFileFor (text, format) {
      const file = targetFile(String(text ?? '').trim(), tts, format ?? tts?.responseFormat ?? 'mp3')
      return file && underRoots(file, roots) ? file : null
    },
    stats: () => ({ ...stats, roots }),
  }
}

export { audioMime, FORMAT_EXT, DEFAULT_MAX_TTS_CHARS }
