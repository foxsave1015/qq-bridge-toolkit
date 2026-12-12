// Image understanding through an OpenAI-compatible chat/completions endpoint.
//
// Vision is an optional side-channel: a photo in a chat becomes a sentence the model can react to. When it
// is not configured, or the provider is down, or the file is too big, this module answers
// `{ available: false, reason }` and the conversation continues unchanged. A feature that throws takes the
// whole relay down, which is the failure mode core/log.mjs exists to prevent.
//
// Why the error strings are built here instead of passed through: an inbound image URL from a chat client
// is usually a signed URL (`?sig=...&token=...`, `X-Amz-Signature=...`). Echoing it into a log line leaks a
// working credential - this repository has already been burned once by a URL that carried signature
// parameters. Every message this file produces names an endpoint as host + path only, never a query string,
// and never the api key.
import path from 'node:path'
import { readFileSync, statSync } from 'node:fs'
import { resolveApiKey } from '../llm.mjs'
import { underRoots, IMAGE_EXT } from './media.mjs'

const DEFAULT_TIMEOUT_MS = 60_000
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024
const DEFAULT_PROMPT = 'Describe this image for a chat reply: what is in it, any visible text, and the tone. Answer in one or two short sentences.'

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}

/**
 * `https://host/v1?sig=deadbeef` -> `host/v1`. host + path is diagnostic enough to find a broken base URL
 * and carries nothing that can be replayed.
 */
export function endpointLabel (baseURL = '') {
  try {
    const url = new URL(String(baseURL))
    return `${url.host}${url.pathname}`.replace(/\/+$/, '')
  } catch {
    return path.basename(String(baseURL || '')) || '(no endpoint)'
  }
}

/** host + path of an image URL, for logs, with the query — and therefore the signature — stripped. */
export function urlLabel (url = '') {
  try {
    const parsed = new URL(String(url))
    return `${parsed.host}${parsed.pathname}`
  } catch {
    return '(unparsable url)'
  }
}

export function visionConfigured (cfg = {}) {
  if (cfg.enabled === false) return false
  return Boolean(cfg.baseURL && cfg.model)
}

/**
 * Is the endpoint reachable as a vision backend? A different model, base URL and key may be configured than
 * for chat; `llm` is the fallback so a single multimodal endpoint needs no extra section.
 */
export function resolveVisionConfig (config = {}, llm = {}) {
  const vision = config.vision ?? {}
  const merged = {
    // Falling back to the chat endpoint is what makes a single local multimodal server work. Falling back
    // to onebotUrl would point vision at the QQ gateway, which speaks no such API.
    baseURL: vision.baseURL || llm.baseURL || '',
    model: vision.model || '',
    apiKey: vision.apiKey || '',
    apiKeyEnv: vision.apiKeyEnv || '',
    timeoutMs: vision.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxTokens: vision.maxTokens ?? 300,
    temperature: vision.temperature ?? 0.2,
    prompt: vision.prompt || DEFAULT_PROMPT,
    maxBytes: vision.maxBytes ?? DEFAULT_MAX_BYTES,
    mediaRoots: vision.mediaRoots ?? config.mediaRoots ?? [],
    detail: vision.detail || 'auto',
  }
  // No explicit vision key means "reuse the chat key", which is how a single local multimodal server works;
  // resolveApiKey keeps the apiKeyEnv precedence identical to the chat path.
  if (!merged.apiKeyEnv && !merged.apiKey && vision.useLlmKey !== false) {
    const chatKey = resolveApiKey(llm)
    if (chatKey) merged.apiKey = chatKey
  }
  return merged
}

export function imageMime (file) {
  return MIME_BY_EXT[path.extname(String(file)).toLowerCase()] ?? null
}

/**
 * Read a local image into a `data:` URI. The path must be inside the roots the caller supplied (the same
 * whitelist outbound.mjs uses for `[image: ...]`), and the size is capped before the bytes are read.
 */
export function imageToDataUri (file, { roots = [], maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const abs = underRoots(file, roots)
  if (!abs) {
    const error = new Error('image path is outside the configured media roots')
    error.code = 'OUTSIDE_ROOTS'
    throw error
  }
  const mime = imageMime(abs)
  if (!mime) {
    const error = new Error(`${path.basename(abs)}: unsupported image type`)
    error.code = 'UNSUPPORTED_TYPE'
    throw error
  }
  const stat = statSync(abs)
  if (!stat.isFile()) {
    const error = new Error(`${path.basename(abs)}: not a regular file`)
    error.code = 'NOT_A_FILE'
    throw error
  }
  if (stat.size > maxBytes) {
    const error = new Error(`${path.basename(abs)} is ${stat.size} bytes, over the ${maxBytes} byte cap`)
    error.code = 'OVER_SIZE'
    throw error
  }
  if (stat.size === 0) {
    const error = new Error(`${path.basename(abs)} is empty`)
    error.code = 'EMPTY_FILE'
    throw error
  }
  return {
    dataUri: `data:${mime};base64,${readFileSync(abs).toString('base64')}`,
    mime,
    bytes: stat.size,
    name: path.basename(abs),
    file: abs,
  }
}

/** OpenAI-compatible multimodal message: text plus one image_url block. */
export function buildVisionMessages (cfg, image) {
  return [
    { role: 'system', content: cfg.prompt || DEFAULT_PROMPT },
    {
      role: 'user',
      content: [
        { type: 'text', text: cfg.userText || 'What is in this image?' },
        { type: 'image_url', image_url: { url: image.dataUri, detail: cfg.detail || 'auto' } },
      ],
    },
  ]
}

/**
 * @param cfg - `{ baseURL, model, apiKey | apiKeyEnv, timeoutMs, maxTokens, maxBytes, mediaRoots, prompt }`
 * @param target - `{ file }` (must sit under mediaRoots) or `{ url }` (http/https, passed through untouched)
 * @param options - `{ log, fetchImpl, roots }`; fetchImpl is injected in tests, so nothing here needs a network.
 * @returns `{ available: true, text, endpoint }` or `{ available: false, reason, endpoint }`. Never throws.
 */
export async function describeImage (cfg = {}, target = {}, { log = console, fetchImpl = globalThis.fetch, roots } = {}) {
  const vision = cfg.model && cfg.baseURL ? cfg : resolveVisionConfig(cfg, cfg.llm ?? {})
  const endpoint = endpointLabel(vision.baseURL)

  if (!visionConfigured(vision)) {
    return { available: false, reason: 'no vision model configured (set vision.baseURL and vision.model)', endpoint }
  }

  let image
  if (typeof target.url === 'string' && target.url.trim()) {
    let parsed
    try { parsed = new URL(target.url) } catch { return { available: false, reason: 'image url could not be parsed', endpoint } }
    if (!/^https?:$/.test(parsed.protocol)) {
      return { available: false, reason: `image url must be http(s), got ${parsed.protocol.replace(':', '')}`, endpoint }
    }
    // The signed URL goes to the provider in the request body and nowhere else: no log line, no error text.
    image = { dataUri: target.url, name: urlLabel(target.url), bytes: null }
  } else if (typeof target.file === 'string' && target.file.trim()) {
    try {
      image = imageToDataUri(target.file, { roots: roots ?? vision.mediaRoots ?? [], maxBytes: vision.maxBytes ?? DEFAULT_MAX_BYTES })
    } catch (error) {
      return { available: false, reason: error.message, endpoint, code: error.code ?? null }
    }
  } else {
    return { available: false, reason: 'nothing to describe: pass { file } or { url }', endpoint }
  }

  const key = resolveApiKey(vision)
  const body = {
    model: vision.model,
    messages: buildVisionMessages(vision, image),
    max_tokens: vision.maxTokens ?? 300,
    temperature: vision.temperature ?? 0.2,
  }
  if (vision.extraBody) Object.assign(body, vision.extraBody)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), vision.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  try {
    const response = await fetchImpl(`${String(vision.baseURL).replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const json = await response.json().catch(() => null)
    if (!response.ok) {
      // The provider's own message is truncated, and a provider body never contains our key - but a URL in
      // it could, so it is stripped of query-looking fragments before it reaches a log.
      const detail = String(JSON.stringify(json) ?? '').slice(0, 200).replace(/[?&](X-Amz-|sig|signature|token|key|access_key)[^&\s"']*/gi, '?redacted')
      return { available: false, reason: `${endpoint}: http ${response.status} ${detail || '(no body)'}`, endpoint }
    }
    const text = String(json?.choices?.[0]?.message?.content ?? '').trim()
    if (!text) return { available: false, reason: `${endpoint}: empty description (finish=${json?.choices?.[0]?.finish_reason ?? 'unknown'})`, endpoint }
    log.info?.(`vision: described ${image.name} via ${endpoint} (${text.length} chars)`)
    return {
      available: true,
      text,
      endpoint,
      source: image.bytes === null ? 'url' : 'file',
      mime: image.mime ?? null,
      bytes: image.bytes,
      usage: json?.usage ?? null,
    }
  } catch (error) {
    if (error.name === 'AbortError') {
      return { available: false, reason: `${endpoint}: timed out after ${vision.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms`, endpoint }
    }
    return { available: false, reason: `${endpoint}: ${error?.cause?.code ?? error?.message ?? 'request failed'}`.slice(0, 240), endpoint }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Turn an inbound image part into text the relay can feed to the chat model. Returns '' when vision is
 * unavailable, so the caller's `if (caption)` branch stays trivial. The part is validated against the roots
 * before anything is read.
 */
export async function captionForParts (cfg, parts = [], options = {}) {
  const { log = console } = options
  const captions = []
  for (const part of parts ?? []) {
    if (!part || (part.kind !== 'image' && part.kind !== 'sticker')) continue
    const result = await describeImage(cfg, { file: part.file, url: part.url }, options)
    if (result.available) captions.push(result.text)
    else log.warn?.(`vision: skipped an image (${result.reason})`)
  }
  return captions.filter(Boolean).join('\n')
}

export { IMAGE_EXT }
