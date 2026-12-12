// Proactive / scheduled outbound messages, independent of any platform.
//
// A relay that only answers is a half-finished assistant: what people actually ask for is "tell me at
// 09:00" and "keep watching this and message me when it changes". Proactive sends are also the easiest
// way for a bot to turn into spam, so this module is mostly brakes - an allowlist callback, a quiet
// window, two rate limiters, and at-most-once semantics per scheduled slot.
//
// Two rules the rest of the file enforces:
//   * Never assume the host time zone. Every wall-clock rule (cron, quiet hours, a bare
//     "YYYY-MM-DD HH:MM") is evaluated in the injected IANA `timeZone` via Intl.DateTimeFormat, so a
//     box in UTC and a laptop in Shanghai schedule the same conversation.
//   * Never compensate for a crash. A restart, a stopped process, or a slow tick must not produce a
//     burst of back-filled messages. Whatever was missed collapses into at most one send, and the next
//     slot is measured from the attempt rather than from history.
//
// State lives in `<store>/schedule.json` and is written atomically. Unlike the relay's transcript
// history (an in-memory session map), this one is deliberately durable: a reminder that vanishes on
// restart is worse than no reminder at all, because the user already believes it is set.
//
// Supported schedule syntax, deliberately narrow - see describeCronSupport():
//   at      one instant: ISO 8601, epoch ms, or "YYYY-MM-DD HH:MM" read in `timeZone`
//   daily   "HH:MM" once per day in `timeZone`
//   every   interval in minutes, or { minutes, hours, days }
//   cron    the 5-field Vixie subset: minute hour day-of-month month day-of-week, with * a a-b a,b */n
//           a-b/n and a/n. No names, no "?", no "L/W/#", no seconds or year fields.
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { attempt } from './log.mjs'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
// `0 0 29 2 *` has to wait for a leap year; beyond this horizon the rule is treated as unusable.
const MAX_LOOKAHEAD_DAYS = 1500
const DEFAULT_LIMITS = { perChatPerHour: 4, globalPerMinute: 20 }

/** Expand one cron field to numbers. Anything outside the documented subset throws with the reason. */
function parseField (raw, min, max, { sundaySeven = false } = {}) {
  const values = new Set()
  for (const item of String(raw).split(',')) {
    if (!item) throw new Error(`cron: empty item in field "${raw}"`)
    const pieces = item.split('/')
    if (pieces.length > 2) throw new Error(`cron: bad step in "${item}"`)
    const [body, stepPart] = pieces
    const step = stepPart === undefined ? 1 : Number(stepPart)
    if (!Number.isInteger(step) || step < 1) throw new Error(`cron: bad step "${stepPart}" in "${item}"`)
    let from = min
    let to = max
    if (body !== '*') {
      if (body.includes('-')) {
        from = Number(body.split('-')[0])
        to = Number(body.split('-')[1])
      } else {
        from = Number(body)
        // Vixie semantics: `5/10` runs from 5 to the end of the range every 10, `5` runs once.
        to = stepPart === undefined ? from : max
      }
    }
    if (!Number.isInteger(from) || !Number.isInteger(to)) throw new Error(`cron: non-numeric item "${item}"`)
    if (sundaySeven) { if (from === 7) from = 0; if (to === 7) to = 0 }
    if (from < min || to > max || from > to) throw new Error(`cron: "${item}" is outside ${min}-${max}`)
    for (let value = from; value <= to; value += step) values.add(sundaySeven && value === 7 ? 0 : value)
  }
  return values
}

function parseCron (expr) {
  const text = String(expr).trim()
  const fields = text.split(/\s+/)
  if (fields.length !== 5) throw new Error(`cron "${text}": expected 5 fields (minute hour dom month dow), got ${fields.length}`)
  if (/[?LW#]/.test(text) || /[a-z]/i.test(text)) throw new Error(`cron "${text}": names, "?", "L", "W" and "#" are not supported - use numbers`)
  const [minute, hour, dom, month, dow] = fields
  const expand = (raw, min, max, options) => [...parseField(raw, min, max, options)].sort((a, b) => a - b)
  return {
    raw: text,
    minute: expand(minute, 0, 59),
    hour: expand(hour, 0, 23),
    dom: expand(dom, 1, 31),
    month: expand(month, 1, 12),
    dow: expand(dow, 0, 7, { sundaySeven: true }),
    // Vixie cron: when both day fields are restricted, a day matches if *either* one fits.
    domRestricted: dom !== '*',
    dowRestricted: dow !== '*',
  }
}

function cronFromDaily (hhmm) {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm).trim())
  if (!match) throw new Error(`daily: "${hhmm}" is not HH:MM`)
  return `${Number(match[2])} ${Number(match[1])} * * *`
}

/** Comma or semicolon separated `HH:MM-HH:MM`; an end earlier than the start wraps past midnight. */
function parseQuietHours (value) {
  const ranges = []
  for (const chunk of String(value).split(/[,;]/)) {
    const text = chunk.trim()
    if (!text) continue
    const match = /^([01]?\d|2[0-3]):([0-5]\d)-([01]?\d|2[0-3]):([0-5]\d)$/.exec(text)
    if (!match) throw new Error(`quietHours: "${text}" is not HH:MM-HH:MM`)
    const start = Number(match[1]) * 60 + Number(match[2])
    const end = Number(match[3]) * 60 + Number(match[4])
    ranges.push({ start, end, wraps: end <= start, source: text })
  }
  if (!ranges.length) throw new Error('quietHours: no range found')
  return ranges
}

const minutesOf = p => p.hour * 60 + p.minute

function quietRangeCovering (ranges, p) {
  const at = minutesOf(p)
  return ranges.find(range => (range.wraps ? at >= range.start || at < range.end : at >= range.start && at < range.end)) ?? null
}

const describeSchedule = task => task.cronText ? `cron "${task.cronText}"`
  : task.daily ? `daily at ${task.daily}`
  : task.everyMs ? `every ${Math.round(task.everyMs / MINUTE_MS)} min`
  : `at ${new Date(task.atMs).toISOString()}`

/**
 * @param options.store - directory holding `schedule.json` (required)
 * @param options.sender - async `(chatKey, text)`; the only outbound path this module has
 * @param options.isAllowed - `(chatKey) => boolean`, the caller's allowlist (relay `allowFrom`).
 *   Required: an unnamed, unvalidated destination is exactly how a scheduled bot starts shouting.
 * @param options.capabilities - adapter capability map; `proactive` must be true to create or run
 * @param options.timeZone - IANA zone every wall-clock rule is read in (default 'UTC', never host)
 * @param options.limits - `{ perChatPerHour, globalPerMinute }`; 0 blocks that lane entirely
 * @param options.revive - `(task) => generatorFn`, re-attaches a generator persisted as `generatorName`
 * @param options.now - `() => epoch ms`, injected so tests never sleep
 */
export function createScheduler ({
  store,
  sender,
  isAllowed,
  capabilities,
  timeZone = 'UTC',
  limits = {},
  retryDelayMs = 60_000,
  maxAttempts = 3,
  revive,
  log = console,
  now = () => Date.now(),
} = {}) {
  if (!store) throw new Error('scheduler: store directory is required')
  if (typeof sender !== 'function') throw new Error('scheduler: sender(chatKey, text) is required')
  if (typeof isAllowed !== 'function') throw new Error('scheduler: isAllowed(chatKey) is required, proactive sends go through the same allowlist as replies')
  const file = path.join(store, 'schedule.json')

  // Building the formatter validates the zone. A typo such as 'Shanghai' must fail here, not quietly
  // resolve to a different offset for every task in the file.
  let formatter
  try {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
  } catch (error) {
    throw new Error(`scheduler: timeZone "${timeZone}" is not usable (${error.message})`)
  }

  const perChatPerHour = Number(limits.perChatPerHour ?? DEFAULT_LIMITS.perChatPerHour)
  const globalPerMinute = Number(limits.globalPerMinute ?? DEFAULT_LIMITS.globalPerMinute)

  const state = { corruptReads: 0, writes: 0, writeErrors: 0, fired: 0, blocked: 0, failed: 0, denied: 0, skipped: 0 }
  let tasks = []
  let sends = []
  let running = false

  // ---- wall clock <-> instant. All conversions go through `formatter`, so the host zone is never read.
  function parts (ms) {
    const seen = {}
    for (const part of formatter.formatToParts(new Date(ms))) if (part.type !== 'literal') seen[part.type] = part.value
    return {
      year: Number(seen.year), month: Number(seen.month), day: Number(seen.day),
      hour: Number(seen.hour) % 24, minute: Number(seen.minute), second: Number(seen.second),
    }
  }

  /** Offset of the configured zone at one instant, in ms. */
  function offsetAt (ms) {
    const p = parts(ms)
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms
  }

  /**
   * Wall clock -> instant. Two passes converge on the right offset; a time skipped by a spring-forward
   * gap resolves to the first instant after the jump instead of throwing, because the user meant
   * "that morning" and a silently dropped reminder is worse.
   */
  function wallToMs ({ year, month, day, hour = 0, minute = 0, second = 0 }) {
    const utc = Date.UTC(year, month - 1, day, hour, minute, second)
    let guess = utc - offsetAt(utc)
    return utc - offsetAt(guess)
  }

  /** Local midnight of the day containing `ms`. */
  function dayStart (ms) {
    const p = parts(ms)
    return wallToMs({ year: p.year, month: p.month, day: p.day })
  }

  /** Same clock time, `n` calendar days away (calendar, not 24h, so DST does not drift the rule). */
  function shiftDays (ms, n) {
    const p = parts(ms)
    const moved = new Date(Date.UTC(p.year, p.month - 1, p.day + n))
    return wallToMs({ year: moved.getUTCFullYear(), month: moved.getUTCMonth() + 1, day: moved.getUTCDate(), hour: p.hour, minute: p.minute })
  }

  /** First instant after `ms` at which the quiet range has ended. */
  function quietEnd (range, ms) {
    const p = parts(ms)
    const total = range.wraps ? range.end + 24 * 60 : range.end
    const dayShift = Math.floor(total / (24 * 60))
    let out = wallToMs({ year: p.year, month: p.month, day: p.day + dayShift, hour: total % (24 * 60) / 60 | 0, minute: total % 60 })
    // Calendar arithmetic across a transition can land at or before the input; walk a day forward.
    let guard = 0
    while (out <= ms && guard < 3) { out += DAY_MS; guard += 1 }
    return out
  }

  // ---- next-fire search. One question matters to the whole module: when does this task next run?
  function nextCronAt (spec, from) {
    const anchor = dayStart(from)
    for (let step = 0; step <= MAX_LOOKAHEAD_DAYS; step += 1) {
      const ms = shiftDays(anchor, step)
      const p = parts(ms)
      if (!spec.month.includes(p.month)) continue
      const domOk = !spec.domRestricted || spec.dom.includes(p.day)
      const weekday = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()
      const dowOk = !spec.dowRestricted || spec.dow.includes(weekday)
      const dayOk = spec.domRestricted && spec.dowRestricted ? (domOk || dowOk) : (domOk && dowOk)
      if (!dayOk) continue
      for (const hour of spec.hour) {
        for (const minute of spec.minute) {
          const candidate = wallToMs({ year: p.year, month: p.month, day: p.day, hour, minute })
          if (candidate >= from) return candidate
        }
      }
    }
    return null
  }

  /** Next cron slot that is outside the quiet window, or null when the rule can never escape it. */
  function firstCronOutsideQuiet (task, from) {
    let cursor = from
    for (let hop = 0; hop < 80; hop += 1) {
      const candidate = nextCronAt(task.cronSpec, cursor)
      if (candidate === null) return null
      if (!task.quiet) return candidate
      const range = quietRangeCovering(task.quiet, parts(candidate))
      if (!range) return candidate
      cursor = quietEnd(range, candidate)
    }
    // Every match of this rule falls inside quiet hours: say so once instead of burning CPU per tick.
    log.warn(`scheduler: task ${task.id} (${describeSchedule(task)}) always lands in its quiet window, disabling`)
    task.enabled = false
    task.lastError = 'schedule always falls inside quietHours'
    return null
  }

  function slotForOnceAt (task, from) {
    let candidate = Math.max(task.atMs, from)
    if (task.quiet) {
      for (let hop = 0; hop < 80; hop += 1) {
        const range = quietRangeCovering(task.quiet, parts(candidate))
        if (!range) return candidate
        candidate = quietEnd(range, candidate)
      }
    }
    return candidate
  }

  function computeNextAt (task, from) {
    if (task.nextAttemptAt && task.nextAttemptAt > from) return task.nextAttemptAt
    // A consumed once-task has no future. Re-enabling it (setEnabled) is the explicit way to fire again.
    if (task.kind === 'once' && task.lastRunAt > 0) {
      if (!task.atMs || task.lastRunAt >= task.atMs) return null
    }
    if (task.everyMs) {
      const anchor = task.lastRunAt > 0 ? task.lastRunAt : task.createdAt
      return anchor + task.everyMs
    }
    if (task.cronSpec) {
      const next = firstCronOutsideQuiet(task, from + 1000)
      return task.kind === 'once' && task.lastRunAt > 0 ? null : next
    }
    return slotForOnceAt(task, from)
  }

  /** `due` returns the slot being honoured, or null. A long downtime collapses into one send. */
  function due (task, at) {
    if (!Number.isFinite(task.nextAt)) {
      task.nextAt = computeNextAt(task, at)
      if (!Number.isFinite(task.nextAt)) return null
    }
    if (at < task.nextAt) return null
    return task.nextAt
  }

  // ---- limiter. A slot is reserved before sending, so a broken target cannot grind through the quota.
  function pruneSends (at) { sends = sends.filter(entry => entry.at > at - HOUR_MS) }

  function limiterCheck (chatKey, at) {
    pruneSends(at)
    if (Number.isFinite(perChatPerHour) && perChatPerHour >= 0) {
      const chat = sends.filter(entry => entry.chatKey === chatKey)
      // A limit of 0 closes the lane, and then there is no recorded send to read freeAt from: `chat[0].at`
      // threw a TypeError straight out of tick() and took the pump down on a documented config value.
      if (chat.length >= perChatPerHour) return { allowed: false, reason: `per-chat ${perChatPerHour}/hour`, freeAt: (chat[0]?.at ?? at) + HOUR_MS }
    }
    if (Number.isFinite(globalPerMinute) && globalPerMinute >= 0) {
      const lastMinute = sends.filter(entry => entry.at > at - MINUTE_MS)
      if (lastMinute.length >= globalPerMinute) return { allowed: false, reason: `global ${globalPerMinute}/minute`, freeAt: (lastMinute[0]?.at ?? at) + MINUTE_MS }
    }
    return { allowed: true }
  }

  // ---- persistence
  function load () {
    if (!existsSync(file)) return
    let raw
    try {
      raw = readFileSync(file, 'utf8')
    } catch (error) {
      log.warn(`scheduler: cannot read ${path.basename(file)}: ${error.message}`)
      return
    }
    let doc
    try {
      doc = JSON.parse(raw)
    } catch (error) {
      state.corruptReads += 1
      const backup = path.join(store, `schedule.corrupt-${state.corruptReads}.json`)
      try { renameSync(file, backup) } catch { /* if the rename fails the next save overwrites it */ }
      log.warn(`scheduler: ${path.basename(file)} is not valid JSON (${error.message}); starting empty, unreadable copy kept as ${path.basename(backup)}`)
      return
    }
    if (!doc || !Array.isArray(doc.tasks)) {
      state.corruptReads += 1
      log.warn('scheduler: schedule.json has no task array; starting empty')
      return
    }
    const restored = []
    for (const task of doc.tasks) {
      if (!task || typeof task.id !== 'string' || typeof task.chatKey !== 'string') { state.corruptReads += 1; continue }
      task.generator = task.generatorName && typeof revive === 'function' ? revive(task) : undefined
      for (const key of ['runs', 'failures', 'attempts', 'nextAttemptAt', 'lastRunAt', 'everyMs', 'atMs']) {
        if (!Number.isFinite(task[key])) task[key] = 0
      }
      task.enabled = task.enabled !== false
      task.cronSpec = null
      task.quiet = null
      // describeSchedule() and publicTask() read the *text* fields, which a restored row only carries as
      // `cron` / `quietHours`. Without this a restarted task displayed "at 1970-01-01" and lost its quiet
      // window in a `/schedule list`, even though the rule itself still fired correctly.
      task.cronText = String(task.cron ?? '')
      task.quietText = String(task.quietHours ?? '')
      try {
        if (task.cron) task.cronSpec = parseCron(task.cron)
        else if (task.daily) { task.daily = String(task.daily); task.cronSpec = parseCron(cronFromDaily(task.daily)) }
        if (task.quietHours) task.quiet = parseQuietHours(task.quietHours)
      } catch (error) {
        state.corruptReads += 1
        task.enabled = false
        log.warn(`scheduler: task ${task.id} has an unreadable rule (${error.message}), kept disabled`)
      }
      // atMs was coerced to 0 a few lines above, so `Number.isFinite(task.atMs)` can never be false
      // here: a row that lost its whole rule stayed enabled, fell through computeNextAt to
      // `Math.max(0, from)`, and therefore sent its text on every tick, forever. No rule at all is
      // unreadable, and unreadable means disabled.
      if (!task.everyMs && !task.cronSpec && !task.atMs) { state.corruptReads += 1; task.enabled = false }
      task.nextAt = computeNextAt(task, Number.isFinite(task.lastRunAt) && task.lastRunAt > 0 ? task.lastRunAt : now())
      restored.push(task)
    }
    tasks = restored
    sends = (Array.isArray(doc.recentSends) ? doc.recentSends : []).filter(entry => entry && Number.isFinite(entry.at) && typeof entry.chatKey === 'string')
    pruneSends(now())
  }

  function save () {
    try {
      mkdirSync(store, { recursive: true })
      const doc = {
        version: 1,
        savedAt: new Date(now()).toISOString(),
        timeZone,
        limits: { perChatPerHour, globalPerMinute },
        // Persisted so a restart cannot clear the way and immediately re-shout.
        recentSends: sends.slice(-500),
        tasks: tasks.map(task => ({
          id: task.id, chatKey: task.chatKey, kind: task.kind, enabled: task.enabled,
          atMs: task.atMs || null, cron: task.cronText || null, everyMs: task.everyMs || null,
          daily: task.daily || null, quietHours: task.quietText || null,
          text: task.text || null, generatorName: task.generatorName || null, data: task.data ?? null,
          createdAt: task.createdAt, lastRunAt: task.lastRunAt, nextAt: Number.isFinite(task.nextAt) ? task.nextAt : null,
          runs: task.runs, failures: task.failures, attempts: task.attempts,
          nextAttemptAt: task.nextAttemptAt, lastError: task.lastError,
        })),
      }
      // Write-then-rename: a crash mid-write leaves the previous file intact instead of a truncated one.
      const tmp = path.join(store, `.schedule.tmp-${process.pid}-${randomUUID().slice(0, 8)}`)
      writeFileSync(tmp, JSON.stringify(doc, null, 2), 'utf8')
      renameSync(tmp, file)
      state.writes += 1
    } catch (error) {
      state.writeErrors += 1
      log.error(`scheduler: could not write ${path.basename(file)}: ${error.message}`)
    }
  }

  // ---- task creation
  function parseAt (value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    const text = String(value).trim()
    // A bare wall clock is read in the scheduler's own zone - that is what "remind me at 9" means to
    // the person typing it. Anything carrying an offset or a Z is taken literally.
    const naked = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text)
    if (naked) {
      return wallToMs({ year: Number(naked[1]), month: Number(naked[2]), day: Number(naked[3]), hour: Number(naked[4]), minute: Number(naked[5]), second: Number(naked[6] ?? 0) })
    }
    const ms = Date.parse(text)
    if (!Number.isFinite(ms)) throw new Error(`at: "${text}" is neither an ISO instant nor "YYYY-MM-DD HH:MM"`)
    return ms
  }

  function create (spec = {}) {
    const chatKey = String(spec.chatKey ?? '').trim()
    if (!chatKey) throw new Error('task needs a chatKey')
    if (capabilities && capabilities.proactive !== true) throw new Error('scheduler: this adapter cannot send proactively (capabilities.proactive is not true)')
    if (!isAllowed(chatKey)) throw new Error(`scheduler: ${chatKey} is not allowed to receive proactive messages`)
    if (spec.kind !== undefined && !['once', 'repeat'].includes(spec.kind)) throw new Error(`task kind must be "once" or "repeat", got "${spec.kind}"`)
    const timing = ['at', 'cron', 'every', 'daily'].filter(key => spec[key] !== undefined && spec[key] !== null && spec[key] !== '')
    if (timing.length !== 1) throw new Error(`task needs exactly one of at/cron/every/daily, got: ${timing.join(', ') || 'none'}`)
    const generator = typeof spec.generator === 'function' ? spec.generator : null
    const text = typeof spec.text === 'string' ? spec.text : ''
    if (!generator && !text.trim()) throw new Error('task needs text or a generator function')

    const task = {
      id: String(spec.id ?? `sch-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`),
      chatKey,
      kind: spec.kind ?? (timing[0] === 'at' ? 'once' : 'repeat'),
      enabled: spec.enabled !== false,
      createdAt: now(),
      lastRunAt: 0, runs: 0, failures: 0, attempts: 0, nextAttemptAt: 0,
      nextAt: Number.NaN,
      lastError: null,
      text, generator,
      generatorName: spec.generatorName ?? (generator ? (generator.name || 'inline') : null),
      data: spec.data ?? null,
      quietText: '', quiet: null,
      cronText: '', cronSpec: null, daily: '', everyMs: 0, atMs: 0,
    }
    if (task.generatorName && !task.generator && typeof revive === 'function') task.generator = revive(task)
    if (spec.quietHours) { task.quietText = String(spec.quietHours); task.quiet = parseQuietHours(task.quietText) }

    if (timing[0] === 'at') {
      task.atMs = parseAt(spec.at)
      if (task.atMs < task.createdAt - DAY_MS) throw new Error(`at: ${new Date(task.atMs).toISOString()} is more than a day in the past`)
    } else if (timing[0] === 'cron') {
      task.cronText = String(spec.cron).trim()
      task.cronSpec = parseCron(task.cronText)
    } else if (timing[0] === 'daily') {
      task.daily = String(spec.daily).trim()
      task.cronSpec = parseCron(cronFromDaily(task.daily))
    } else {
      const value = spec.every
      const ms = typeof value === 'object' && value !== null
        ? Number(value.minutes ?? 0) * MINUTE_MS + Number(value.hours ?? 0) * HOUR_MS + Number(value.days ?? 0) * DAY_MS
        : Number(value) * MINUTE_MS
      if (!Number.isFinite(ms) || ms < MINUTE_MS) throw new Error(`every: needs at least one minute, got ${JSON.stringify(value)}`)
      task.everyMs = ms
    }

    if (tasks.some(other => other.id === task.id)) throw new Error(`task id ${task.id} already exists`)
    if (!task.text && !task.generator) throw new Error(`task ${task.id} lost its generator: pass generator or generatorName plus a revive() callback`)
    task.nextAt = computeNextAt(task, now())
    if (!Number.isFinite(task.nextAt)) throw new Error(`task ${task.id} has no future slot in ${timeZone}`)
    tasks.push(task)
    save()
    return publicTask(task)
  }

  function publicTask (task) {
    return {
      id: task.id, chatKey: task.chatKey, kind: task.kind, enabled: task.enabled,
      schedule: describeSchedule(task), timeZone,
      nextAt: Number.isFinite(task.nextAt) ? new Date(task.nextAt).toISOString() : null,
      lastRunAt: task.lastRunAt ? new Date(task.lastRunAt).toISOString() : null,
      runs: task.runs, failures: task.failures, attempts: task.attempts,
      quietHours: task.quietText || null, lastError: task.lastError,
    }
  }

  // ---- the pump. Call it from a timer or from the relay's own loop; it is safe to overlap.
  async function tick (at = now()) {
    if (running) return { inFlight: true, fired: 0, blocked: 0, failed: 0, denied: 0, skipped: 0 }
    running = true
    const summary = { inFlight: false, fired: 0, blocked: 0, failed: 0, denied: 0, skipped: 0, refs: [] }
    try {
      for (const task of tasks.slice()) {
        if (!task.enabled) continue
        const slot = due(task, at)
        if (slot === null) continue

        // Permission is re-checked when sending, not only at creation: allowlist entries get revoked.
        if ((capabilities && capabilities.proactive !== true) || !isAllowed(task.chatKey)) {
          state.denied += 1
          summary.denied += 1
          task.lastError = 'chatKey is not in the allowlist'
          log.warn(`scheduler: refusing ${task.id} -> ${task.chatKey}: not allowed for a proactive send`)
          if (task.kind === 'once') task.enabled = false
          else { task.lastRunAt = at; task.nextAt = computeNextAt(task, at) }
          continue
        }

        // Quiet hours are a hard stop, not only a hint for the slot: an interval rule, a rate-limit
        // retry or a coarse tick can all put the attempt itself inside the window. Dropping the attempt
        // spends nothing, and the next tick re-reads the clock, so the task resumes as soon as it may.
        if (task.quiet && quietRangeCovering(task.quiet, parts(at))) {
          task.nextAt = at + MINUTE_MS
          task.lastError = 'held for quietHours'
          state.skipped += 1
          summary.skipped += 1
          continue
        }

        let rendered = task.text
        if (task.generator) {
          const result = await attempt(`schedule:generate ${task.id}`, log, () => task.generator(task), { refSeed: task.chatKey })
          if (!result.ok) {
            summary.failed += 1; state.failed += 1; summary.refs.push(result.ref)
            task.lastError = result.error.message
            // A failed render used to leave the slot unconsumed, so every tick re-attempted it: an
            // unbounded retry loop against a broken tool endpoint. Back off exactly like a send failure.
            task.attempts += 1
            if (task.kind === 'once' && task.attempts >= maxAttempts) {
              task.enabled = false
              task.nextAt = Number.NaN
              log.error(`scheduler: task ${task.id} gave up after ${task.attempts} attempts (ref ${result.ref})`)
            } else {
              task.nextAttemptAt = at + retryDelayMs
              task.nextAt = computeNextAt(task, at)
            }
            continue
          }
          rendered = result.value
        }
        if (!String(rendered ?? '').trim()) {
          // Nothing to say is a legitimate answer; it still consumes the slot, so the next attempt is
          // the next period rather than an immediate retry storm.
          summary.skipped += 1
          state.skipped += 1
          task.lastRunAt = at
          task.nextAt = computeNextAt(task, at)
          continue
        }

        const gate = limiterCheck(task.chatKey, at)
        if (!gate.allowed) {
          state.blocked += 1
          summary.blocked += 1
          task.nextAttemptAt = Math.max(at + MINUTE_MS, gate.freeAt)
          task.lastError = `rate limited (${gate.reason})`
          log.warn(`scheduler: ${task.id} held back (${gate.reason}), retry at ${new Date(task.nextAttemptAt).toISOString()}`)
          continue
        }

        sends.push({ at, chatKey: task.chatKey })
        task.attempts += 1
        const result = await attempt(`schedule:send ${task.id}`, log, () => sender(task.chatKey, String(rendered)), { refSeed: task.chatKey })
        if (result.ok) {
          task.runs += 1
          task.failures = 0
          task.attempts = 0
          task.lastError = null
          state.fired += 1
          summary.fired += 1
        } else {
          task.failures += 1
          state.failed += 1
          summary.failed += 1
          summary.refs.push(result.ref)
          task.lastError = result.error.message
        }
        // The attempt, successful or not, consumes the slot. Retrying a hard failure inside the same
        // period is how a bot ends up shouting the same sentence twenty times.
        task.lastRunAt = at
        if (task.kind === 'once') {
          if (result.ok) task.enabled = false
          else if (task.attempts >= maxAttempts) {
            task.enabled = false
            log.error(`scheduler: task ${task.id} gave up after ${task.attempts} attempts (ref ${result.ref})`)
          } else {
            task.nextAttemptAt = at + retryDelayMs
          }
        }
        task.nextAt = computeNextAt(task, at)
      }
      pruneSends(at)
      save()
      return summary
    } finally {
      running = false
    }
  }

  load()

  return {
    create,
    tick,
    /** Optional driver for a long-running relay. The timer is unref'd so it never holds a test open. */
    start ({ intervalMs = 30_000 } = {}) {
      let stopped = false
      const timer = setInterval(() => {
        if (stopped) return
        void tick().catch(error => log.error(`scheduler: tick failed: ${error.message}`))
      }, Math.max(1000, intervalMs))
      timer.unref?.()
      return () => { stopped = true; clearInterval(timer) }
    },
    get (idOrTask) {
      const id = typeof idOrTask === 'string' ? idOrTask : idOrTask?.id
      const task = tasks.find(entry => entry.id === id)
      return task ? publicTask(task) : null
    },
    list ({ chatKey = '', includeDisabled = false } = {}) {
      return tasks
        .filter(task => (includeDisabled || task.enabled) && (!chatKey || task.chatKey === chatKey))
        .map(publicTask)
        .sort((a, b) => String(a.nextAt ?? '9999') < String(b.nextAt ?? '9999') ? -1 : 1)
    },
    remove (id) {
      const before = tasks.length
      tasks = tasks.filter(task => task.id !== id)
      if (tasks.length === before) return false
      save()
      return true
    },
    /** Re-enabling a consumed once-task intentionally fires it again: that is what "resend it" means. */
    setEnabled (id, enabled) {
      const task = tasks.find(entry => entry.id === id)
      if (!task) return false
      task.enabled = Boolean(enabled)
      if (task.enabled) { task.attempts = 0; task.nextAttemptAt = 0; task.lastRunAt = 0; task.nextAt = computeNextAt(task, now()) }
      else task.nextAt = Number.NaN
      save()
      return true
    },
    preview (idOrTask) {
      const task = tasks.find(entry => entry.id === (typeof idOrTask === 'string' ? idOrTask : idOrTask?.id))
      return task && Number.isFinite(task.nextAt) ? task.nextAt : null
    },
    stats: () => ({ tasks: tasks.length, enabled: tasks.filter(task => task.enabled).length, timeZone, recentSends: sends.length, running, ...state }),
  }
}

/** The honest, documented scope of the cron subset - narrower than a real parser, but testable. */
export function describeCronSupport () {
  return {
    fields: 'exactly 5: minute hour day-of-month month day-of-week',
    perField: '*   a   a-b   a,b,c   */n   a-b/n   a/n',
    ranges: { minute: '0-59', hour: '0-23', dom: '1-31', month: '1-12', dow: '0-7 (0 and 7 are Sunday)' },
    notSupported: ['day/month names (MON, JAN)', '"?", "L", "W", "#"', '6- or 7-field forms (no seconds, no year)', 'lists with steps (a,b/n)'],
    domDowSemantics: 'when both day fields are restricted, a day matches if either fits (Vixie cron)',
    wallClock: 'resolved in the configured timeZone, so DST transitions do not drift the rule; a time skipped by a spring-forward gap fires just after the gap',
    horizon: `search stops after ${MAX_LOOKAHEAD_DAYS} days, which covers leap-year rules`,
  }
}

/** Validate a cron string up front, for a `/schedule` command that wants to answer "no, and why". */
export const validateCron = parseCron

/** Same for quiet windows, so a command can echo the parsed ranges back to the user. */
export const validateQuietHours = parseQuietHours
