// Split an outgoing reply into multiple messages instead of cutting it off.
//
// Truncating silently loses the answer; hosted QQ bridges send a chunk limit (the official
// tencent-connect/dsh-qqbot uses 4500 chars) and split on natural boundaries. Chat replies are short,
// but a long paste (a summary, a list, a code explanation) must survive intact.
const SENTENCE_END = /([。！？!?\n])/

/**
 * @param segments - OneBot 11 segments, text or media.
 * @param limit - characters per outgoing message.
 * @returns an array of segment arrays, each within limit where that is achievable.
 */
export function splitSegments (segments, limit) {
  if (!Array.isArray(segments) || segments.length === 0) return []
  const chunks = []
  let current = []
  let size = 0

  const flush = () => { if (current.length) { chunks.push(current); current = []; size = 0 } }
  const push = segment => { current.push(segment); if (segment.type === 'text') size += segment.data.text.length }

  for (const segment of segments) {
    if (segment.type !== 'text') { push(segment); continue }

    let text = segment.data.text
    while (text.length + size > limit) {
      const room = Math.max(0, limit - size)
      let cut = room
      // Prefer a break at the last sentence end within the allowed room; a hard cut only if there is none.
      const window = text.slice(0, room)
      const matches = [...window.matchAll(new RegExp(SENTENCE_END.source, 'g'))]
      if (matches.length) cut = matches.at(-1).index + 1
      else if (window.includes(' ')) cut = window.lastIndexOf(' ') + 1
      if (cut <= 0) cut = Math.min(text.length, limit)
      push({ type: 'text', data: { text: text.slice(0, cut) } })
      text = text.slice(cut)
      flush()
    }
    if (text) push({ type: 'text', data: { text } })
  }
  flush()
  return chunks
}

/** Total characters across the text segments of a chunk list. */
export function charCount (segments) {
  return segments.filter(s => s?.type === 'text').reduce((sum, s) => sum + s.data.text.length, 0)
}
