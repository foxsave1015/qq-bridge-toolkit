// Chat-completion call with an explicit retry policy, for local and cloud endpoints alike.
//
// Two wire protocols: OpenAI chat completions (the default) and Anthropic Messages
// (`api: "anthropic"`), which DeepSeek's account route speaks. The retry policy is shared.
//
// Retrying is not universally safe: a timeout means the provider may already have generated (and
// charged for) the answer, so timeouts are never retried. Only connection-level failures and 429/5xx
// are retried, with backoff.
import path from 'node:path'

export function resolveApiKey (llm = {}) {
  if (llm.apiKeyEnv && process.env[llm.apiKeyEnv]) return process.env[llm.apiKeyEnv]
  return llm.apiKey || null
}

// DeepSeek's account route authenticates with the grant token in x-dsh-auth-token,
// not a Bearer api key, and expects the client identity headers beside it.
function anthropicHeaders (llm, key) {
  const headers = {
    'content-type': 'application/json',
    'anthropic-version': llm.anthropicVersion || '2023-06-01',
    'x-client-platform': llm.clientPlatform || 'desktop-win',
  }
  if (llm.clientVersion) headers['x-client-version'] = llm.clientVersion
  if (key) {
    if (llm.authStyle === 'x-dsh-auth-token') headers['x-dsh-auth-token'] = key
    else headers['x-api-key'] = key
  }
  return headers
}

// Messages format keeps system prompts out of the message list; consecutive same-role
// turns are merged because the API rejects alternation breaks.
function toAnthropicBody (llm, messages) {
  const system = []
  const turns = []
  for (const message of messages) {
    const text = String(message.content ?? '')
    if (message.role === 'system') { system.push(text); continue }
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const last = turns[turns.length - 1]
    if (last && last.role === role) last.content += '\n' + text
    else turns.push({ role, content: text })
  }
  const body = { model: llm.model, max_tokens: llm.maxTokens ?? 400, messages: turns }
  if (system.length) body.system = system.join('\n\n')
  if (llm.temperature !== undefined) body.temperature = llm.temperature
  if (llm.extraBody) Object.assign(body, llm.extraBody)
  return body
}

// Only text blocks are the answer; thinking blocks are the model's scratchpad and must
// not leak into a chat reply. Their length is kept for the empty-answer diagnostic.
function fromAnthropicResponse (json) {
  const blocks = Array.isArray(json?.content) ? json.content : []
  const text = blocks.filter(block => block?.type === 'text').map(block => String(block.text ?? '')).join('').trim()
  const thinkingChars = blocks.filter(block => block?.type === 'thinking')
    .reduce((sum, block) => sum + String(block.thinking ?? '').length, 0)
  const usage = json?.usage ? {
    prompt_tokens: json.usage.input_tokens ?? null,
    completion_tokens: json.usage.output_tokens ?? null,
    total_tokens: (json.usage.input_tokens ?? 0) + (json.usage.output_tokens ?? 0),
  } : null
  return { text, thinkingChars, usage, finishReason: json?.stop_reason ?? null }
}

const connectFailure = error => ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET'].includes(error?.cause?.code)

/**
 * @param llm - `{ baseURL, model, apiKey | apiKeyEnv, reasoningEffort, maxTokens, temperature, timeoutMs, retries, api }`
 * @param messages - OpenAI-style message list (system roles included; translated for anthropic).
 * @returns the completion text, with reasoning excluded by construction.
 */
export async function chatCompletion (llm, messages, { log } = {}) {
  const key = resolveApiKey(llm)
  const anthropic = llm.api === 'anthropic'
  let url, headers, body
  if (anthropic) {
    url = `${(llm.baseURL || '').replace(/\/+$/, '')}/messages`
    headers = anthropicHeaders(llm, key)
    body = toAnthropicBody(llm, messages)
  } else {
    url = `${(llm.baseURL || '').replace(/\/+$/, '')}/chat/completions`
    headers = { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }
    body = {
      model: llm.model,
      messages,
      max_tokens: llm.maxTokens ?? 400,
      temperature: llm.temperature ?? 0.8,
    }
    if (llm.reasoningEffort) body.reasoning_effort = llm.reasoningEffort
    if (llm.extraBody) Object.assign(body, llm.extraBody)
  }

  const attempts = Math.max(1, (llm.retries ?? 2) + 1)
  const base = llm.retryDelayMs ?? 800
  let lastError

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), llm.timeoutMs ?? 90000)
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      const json = await response.json().catch(() => null)
      if (response.status === 429 || response.status >= 500) {
        const error = new Error(`llm http ${response.status}`)
        error.retryable = true
        throw error
      }
      if (!response.ok) {
        throw new Error(`llm http ${response.status}: ${JSON.stringify(json)?.slice(0, 300) ?? '(no body)'}`)
      }
      if (anthropic) {
        const parsed = fromAnthropicResponse(json)
        if (!parsed.text) {
          throw new Error(`llm ${llm.baseURL} returned no content (finish=${parsed.finishReason}, thinking_chars=${parsed.thinkingChars}, completion_tokens=${json?.usage?.output_tokens ?? '?'})`)
        }
        return { text: parsed.text, usage: parsed.usage, finishReason: parsed.finishReason }
      }
      const message = json?.choices?.[0]?.message
      const text = String(message?.content ?? '').trim()
      if (!text) {
        const reasoning = message?.reasoning_content ? String(message.reasoning_content).length : 0
        throw new Error(`llm ${llm.baseURL} returned no content (finish=${json?.choices?.[0]?.finish_reason}, reasoning_chars=${reasoning}, completion_tokens=${json?.usage?.completion_tokens ?? '?'})`)
      }
      return { text, usage: json?.usage ?? null, finishReason: json?.choices?.[0]?.finish_reason ?? null }
    } catch (error) {
      if (error.name === 'AbortError') {
        throw new Error(`llm ${llm.baseURL} timed out after ${llm.timeoutMs ?? 90000} ms (not retried: the provider may have already answered)`)
      }
      lastError = error
      const retriable = error.retryable === true || connectFailure(error)
      if (!retriable || attempt + 1 >= attempts) throw error
      const wait = base * 2 ** attempt
      log?.warn?.(`llm attempt ${attempt + 1} failed (${error.message}); retrying in ${wait} ms`)
      await new Promise(resolve => setTimeout(resolve, wait))
    } finally {
      clearTimeout(timer)
    }
  }
  throw lastError ?? new Error('llm call failed')
}

/** Human-readable endpoint label for logs; never includes the key. */
export function describeEndpoint (llm = {}) {
  const host = (() => { try { return new URL(llm.baseURL).host } catch { return path.basename(String(llm.baseURL || '')) } })()
  return `${llm.model || '(no model)'} @ ${host}`
}
