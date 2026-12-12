// Chat-completion call with an explicit retry policy, for local and cloud endpoints alike.
//
// Retrying is not universally safe: a timeout means the provider may already have generated (and
// charged for) the answer, so timeouts are never retried. Only connection-level failures and 429/5xx
// are retried, with backoff.
import path from 'node:path'

export function resolveApiKey (llm = {}) {
  if (llm.apiKeyEnv && process.env[llm.apiKeyEnv]) return process.env[llm.apiKeyEnv]
  return llm.apiKey || null
}

const connectFailure = error => ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET'].includes(error?.cause?.code)

/**
 * @param llm - `{ baseURL, model, apiKey | apiKeyEnv, reasoningEffort, maxTokens, temperature, timeoutMs, retries }`
 * @param messages - OpenAI-style message list.
 * @returns the completion text, with reasoning excluded by construction.
 */
export async function chatCompletion (llm, messages, { log } = {}) {
  const key = resolveApiKey(llm)
  const body = {
    model: llm.model,
    messages,
    max_tokens: llm.maxTokens ?? 400,
    temperature: llm.temperature ?? 0.8,
  }
  if (llm.reasoningEffort) body.reasoning_effort = llm.reasoningEffort
  if (llm.extraBody) Object.assign(body, llm.extraBody)

  const attempts = Math.max(1, (llm.retries ?? 2) + 1)
  const base = llm.retryDelayMs ?? 800
  let lastError

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), llm.timeoutMs ?? 90000)
    try {
      const response = await fetch(`${(llm.baseURL || '').replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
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
