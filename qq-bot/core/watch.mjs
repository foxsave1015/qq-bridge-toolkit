// Console watcher: one line per stage of a turn, so what the bot decided is visible without a log file.
//
// The point is not decoration. The failure modes in this stack are silent by design — a message is ignored
// because it is not allowlisted, a group message is recorded but not answered because nobody said @, a reply
// arrives but never reaches QQ because the gateway is not logged in. A terminal that shows inbound, wake
// decision, model time and outbound parts makes those obvious in seconds instead of an evening.
//
// Pure text, no ANSI: it has to be readable when redirected to a file, and CI greps it.

export const STAGES = ['inbound', 'ignored', 'not-woken', 'command', 'model', 'outbound', 'error', 'gateway']

export function createWatch ({ sink = line => process.stdout.write(line + '\n'), enabled = false, show = STAGES } = {}) {
  const active = new Set(show)
  const history = []
  let sequence = 0

  function emit (stage, fields = {}) {
    if (!enabled || !active.has(stage)) return
    sequence += 1
    const stamp = new Date().toISOString().slice(11, 23)
    const parts = [`#${String(sequence).padStart(3, '0')}`, stamp, stage.padEnd(9)]
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined || value === null || value === '') continue
      parts.push(`${key}=${typeof value === 'object' ? JSON.stringify(value) : value}`)
    }
    const line = parts.join(' ')
    history.push({ stage, at: Date.now(), fields })
    if (history.length > 500) history.shift()
    sink(line)
  }

  return {
    enabled: () => enabled,
    setEnabled (next) { enabled = Boolean(next) },
    stages: STAGES,
    history: (count = 50) => history.slice(-count),
    inbound: (fields) => emit('inbound', fields),
    ignored: (fields) => emit('ignored', fields),
    notWoken: (fields) => emit('not-woken', fields),
    command: (fields) => emit('command', fields),
    model: (fields) => emit('model', fields),
    outbound: (fields) => emit('outbound', fields),
    error: (fields) => emit('error', fields),
    gateway: (fields) => emit('gateway', fields),
  }
}

/** Segment kinds as a compact label: text+reply+image instead of dumping payloads to a screen. */
export function describeParts (parts) {
  return (parts ?? []).map(part => part.kind === 'text' ? `text(${(part.text ?? '').length})` : (part.kind ?? part.type)).join('+')
}
