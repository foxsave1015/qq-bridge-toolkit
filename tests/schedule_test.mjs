// Offline tests for the proactive scheduler (qq-bot/core/schedule.mjs).
//
//   node tests/schedule_test.mjs
//
// Every clock reading is injected (`now`), so these tests never sleep and a DST or quiet-hours
// assertion is expressed as an absolute UTC instant. Nothing leaves the process: `sender` is a stub
// and the store is a fresh os.tmpdir() directory that is removed on exit.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createScheduler, describeCronSupport, validateCron, validateQuietHours } from '../qq-bot/core/schedule.mjs'

const T = iso => Date.parse(iso)
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

let cases = 0
const failures = []
const check = (label, condition, detail = '') => {
  cases += 1
  if (condition) console.log(`  ok   ${label}`)
  else { failures.push(label); console.log(`  FAIL ${label} ${detail}`) }
}
const captureLog = () => {
  const lines = { warn: [], error: [], info: [], debug: [] }
  const log = {
    warn: message => lines.warn.push(String(message)),
    error: message => lines.error.push(String(message)),
    info: message => lines.info.push(String(message)),
    debug: message => lines.debug.push(String(message)),
  }
  return { log, lines }
}
const thrown = fn => {
  try { fn(); return null } catch (error) { return String(error?.message ?? error) }
}
// Independent wall-clock reader, so a time-zone assertion does not lean on the code under test.
const localParts = (ms, timeZone) => {
  const seen = {}
  for (const part of new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') seen[part.type] = Number(part.value)
  }
  return seen
}
const iso = ms => (ms === null || ms === undefined || Number.isNaN(ms) ? String(ms) : new Date(ms).toISOString())

const dirs = []
const temp = prefix => {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${prefix}-`))
  dirs.push(dir)
  return dir
}
process.on('exit', () => {
  for (const dir of dirs) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* already gone */ } }
})

function fixture ({ timeZone = 'UTC', limits = {}, capabilities = { proactive: true }, allow = () => true, sender = null, maxAttempts, retryDelayMs, revive, at = T('2026-06-01T00:00:00Z') } = {}) {
  const store = temp('qq-sched')
  const clock = { at }
  const sent = []
  const logger = captureLog()
  const options = () => ({
    store,
    timeZone,
    capabilities,
    limits,
    maxAttempts,
    retryDelayMs,
    revive,
    isAllowed: chatKey => allow(chatKey),
    sender: sender ?? (async (chatKey, text) => { sent.push({ at: clock.at, chatKey, text }) }),
    log: logger.log,
    now: () => clock.at,
  })
  const api = { store, clock, sent, logger, options, at: ms => { clock.at = ms }, scheduler: createScheduler(options()) }
  // Moving the clock with every tick keeps the recorded send time equal to the slot being honoured, so a
  // quiet-hours or cadence assertion can be made about the send itself and not just its count.
  const rawTick = api.scheduler.tick
  api.scheduler.tick = async atMs => {
    if (Number.isFinite(atMs)) clock.at = atMs
    return rawTick(atMs)
  }
  api.reopen = () => {
    api.scheduler = createScheduler(options())
    const reopenedTick = api.scheduler.tick
    api.scheduler.tick = async atMs => {
      if (Number.isFinite(atMs)) clock.at = atMs
      return reopenedTick(atMs)
    }
    return api.scheduler
  }
  api.dirEntries = () => readdirSync(store)
  return api
}

const privateChat = 'onebot11:private:1001'
const groupChat = 'onebot11:group:2002'

console.log('1) construction contract: refuse to boot an unsafe scheduler')
{
  const store = temp('qq-sched')
  check('a store directory is required', thrown(() => createScheduler({ sender: async () => {}, isAllowed: () => true }))?.includes('store directory'))
  check('a sender is required', thrown(() => createScheduler({ store, isAllowed: () => true }))?.includes('sender(chatKey, text) is required'))
  check('an allowlist callback is required, there is no default-allow', thrown(() => createScheduler({ store, sender: async () => {} }))?.includes('isAllowed'))
  check('a typo in the time zone fails loudly instead of drifting', thrown(() => createScheduler({ store, sender: async () => {}, isAllowed: () => true, timeZone: 'Shanghai' }))?.includes('is not usable'))
  const hostFree = createScheduler({ store, sender: async () => {}, isAllowed: () => true, now: () => T('2026-06-01T00:00:00Z') })
  hostFree.create({ chatKey: privateChat, daily: '09:00', text: 'd', id: 'dflt' })
  check('with no timeZone given the rule is read in UTC, not the host zone', hostFree.preview('dflt') === T('2026-06-01T09:00:00Z'), iso(hostFree.preview('dflt')))
  check('stats reports the zone the store was built with', hostFree.stats().timeZone === 'UTC', JSON.stringify(hostFree.stats()))
  check('describeCronSupport documents the narrow subset', describeCronSupport().fields.includes('exactly 5') && describeCronSupport().notSupported.some(item => item.includes('MON')), JSON.stringify(describeCronSupport()))
}

console.log('\n2) cron subset that must work: */n, ranges, lists, steps, Sunday as 0 and 7')
{
  const every15 = fixture()
  every15.at(T('2026-06-01T10:50:00Z'))
  const step = every15.scheduler.create({ chatKey: privateChat, cron: '*/15 * * * *', text: 'tick', id: 'step' })
  check('*/15 rolls over the hour boundary', every15.scheduler.preview('step') === T('2026-06-01T11:00:00Z'), iso(every15.scheduler.preview('step')))
  every15.at(T('2026-06-01T11:00:01Z'))
  await every15.scheduler.tick(every15.clock.at)
  check('the next */15 slot after 11:00 is 11:15', every15.scheduler.preview('step') === T('2026-06-01T11:15:00Z'), iso(every15.scheduler.preview('step')))
  check('one cron slot produces exactly one send', every15.sent.filter(entry => entry.text === 'tick').length === 1)

  const stepped = fixture()
  stepped.at(T('2026-06-01T10:00:00Z'))
  stepped.scheduler.create({ chatKey: privateChat, cron: '5-20/5 * * * *', text: 'r', id: 'r' })
  check('5-20/5 expands to 5,10,15,20 and starts at :05', stepped.scheduler.preview('r') === T('2026-06-01T10:05:00Z'), iso(stepped.scheduler.preview('r')))
  const marks = []
  for (const offset of [5, 10, 15, 20, 25]) {
    stepped.at(T('2026-06-01T10:00:00Z') + offset * MIN)
    await stepped.scheduler.tick(stepped.clock.at)
    marks.push(stepped.scheduler.preview('r'))
  }
  check('a-b/n fires at 5,10,15,20 and then jumps the hour to :05', stepped.sent.length === 4 && marks[3] === T('2026-06-01T11:05:00Z') && marks[4] === T('2026-06-01T11:05:00Z'), JSON.stringify(marks.map(iso)))

  const from5 = fixture()
  from5.at(T('2026-06-01T10:56:00Z'))
  from5.scheduler.create({ chatKey: privateChat, cron: '5/10 * * * *', text: 'v', id: 'v' })
  check('a/n runs to the end of the field range (Vixie), next is 11:05', from5.scheduler.preview('v') === T('2026-06-01T11:05:00Z'), iso(from5.scheduler.preview('v')))

  const listed = fixture()
  listed.at(T('2026-06-01T00:30:00Z'))
  listed.scheduler.create({ chatKey: privateChat, cron: '0,30 8,20 * * *', text: 'l', id: 'l' })
  check('comma lists expand in both hour and minute', listed.scheduler.preview('l') === T('2026-06-01T08:00:00Z'), iso(listed.scheduler.preview('l')))

  const sunday7 = fixture()
  sunday7.at(T('2026-06-01T00:00:00Z'))
  sunday7.scheduler.create({ chatKey: privateChat, cron: '0 0 * * 7', text: 'sun', id: 'sun' })
  check('day-of-week 7 is Sunday', sunday7.scheduler.preview('sun') === T('2026-06-07T00:00:00Z'), iso(sunday7.scheduler.preview('sun')))
  const sunday0 = fixture()
  sunday0.at(T('2026-06-01T00:00:00Z'))
  sunday0.scheduler.create({ chatKey: privateChat, cron: '0 0 * * 0', text: 'sun0', id: 'sun0' })
  check('day-of-week 0 is the same Sunday', sunday0.scheduler.preview('sun0') === T('2026-06-07T00:00:00Z'), iso(sunday0.scheduler.preview('sun0')))

  // Vixie rule: when both day fields are restricted, a day matches if either one fits.
  const vixie = fixture()
  vixie.at(T('2026-06-01T00:00:00Z'))
  vixie.scheduler.create({ chatKey: privateChat, cron: '0 0 13 * 5', text: 'vx', id: 'vx' })
  check('dom+dow are OR-ed, so the next Friday (Jun 5) fires first', vixie.scheduler.preview('vx') === T('2026-06-05T00:00:00Z'), iso(vixie.scheduler.preview('vx')))
  vixie.at(T('2026-06-05T00:00:01Z'))
  await vixie.scheduler.tick(vixie.clock.at)
  check('the OR also matches the following Friday, Jun 12', vixie.scheduler.preview('vx') === T('2026-06-12T00:00:00Z'), iso(vixie.scheduler.preview('vx')))
  vixie.at(T('2026-06-12T00:00:01Z'))
  await vixie.scheduler.tick(vixie.clock.at)
  check('and the 13th fires on its own day-of-month match, one day later', vixie.scheduler.preview('vx') === T('2026-06-13T00:00:00Z'), iso(vixie.scheduler.preview('vx')))

  const leap = fixture()
  leap.at(T('2026-06-01T00:00:00Z'))
  leap.scheduler.create({ chatKey: privateChat, cron: '0 0 29 2 *', text: 'leap', id: 'leap' })
  check('a leap-only rule waits for 2028-02-29 inside the horizon', leap.scheduler.preview('leap') === T('2028-02-29T00:00:00Z'), iso(leap.scheduler.preview('leap')))
}

console.log('\n3) cron subset that must be rejected, with a reason')
{
  for (const [expr, why] of [['0 9 * * MON', 'day names'], ['*/5 9 * JAN *', 'month names'], ['0 0 ? * *', 'the "?" placeholder'], ['0 0 L * *', '"L" last-day'], ['0 0 * * 5#3', '"#" nth weekday'], ['0 0 * * * *', '6 fields (seconds)'], ['0 0 * * 8', 'day-of-week out of range'], ['60 * * * *', 'minute out of range'], ['* * * *', '4 fields'], ['0,, 0 * * *', 'empty list item']]) {
    const message = thrown(() => validateCron(expr))
    check(`rejects ${expr} (${why})`, /cron/.test(message ?? ''), String(message))
  }
  check('rejects an unparsable quiet window', thrown(() => validateQuietHours('25:00-26:00'))?.includes('HH:MM-HH:MM'))
  check('rejects an empty quiet window', thrown(() => validateQuietHours(''))?.includes('no range'))
  const setup = fixture()
  check('create() refuses a bad cron', Boolean(thrown(() => setup.scheduler.create({ chatKey: privateChat, cron: '0 9 * * MON', text: 'x' }))))
  check('create() refuses two timing keys at once', Boolean(thrown(() => setup.scheduler.create({ chatKey: privateChat, cron: '0 9 * * *', every: 30, text: 'x' }))))
  check('create() refuses no timing key at all', Boolean(thrown(() => setup.scheduler.create({ chatKey: privateChat, text: 'x' }))))
  check('create() refuses an empty message with no generator', Boolean(thrown(() => setup.scheduler.create({ chatKey: privateChat, cron: '0 9 * * *', text: '  ' }))))
  check('create() refuses an unknown kind', thrown(() => setup.scheduler.create({ chatKey: privateChat, cron: '0 9 * * *', text: 'x', kind: 'sometimes' }))?.includes('"once" or "repeat"'))
  check('create() refuses a sub-minute interval', Boolean(thrown(() => setup.scheduler.create({ chatKey: privateChat, every: 0.5, text: 'x' }))))
  check('create() refuses a duplicate id', Boolean(thrown(() => {
    setup.scheduler.create({ chatKey: privateChat, cron: '0 9 * * *', text: 'x', id: 'dup' })
    setup.scheduler.create({ chatKey: privateChat, cron: '0 10 * * *', text: 'x', id: 'dup' })
  })))
  check('create() refuses a missing chatKey', Boolean(thrown(() => setup.scheduler.create({ cron: '0 9 * * *', text: 'x' }))))
}

console.log('\n4) wall clock is read in the injected zone, never the host zone')
{
  const sh = fixture({ timeZone: 'Asia/Shanghai' })
  sh.at(T('2026-03-10T00:00:00Z'))
  sh.scheduler.create({ chatKey: privateChat, daily: '09:00', text: 'cn', id: 'cn' })
  check('daily 09:00 in Asia/Shanghai is 01:00Z', sh.scheduler.preview('cn') === T('2026-03-10T01:00:00Z'), iso(sh.scheduler.preview('cn')))

  const utc = fixture({ timeZone: 'UTC' })
  utc.at(T('2026-03-10T00:00:00Z'))
  utc.scheduler.create({ chatKey: privateChat, daily: '09:00', text: 'eu', id: 'eu' })
  check('the same rule under UTC is 8 hours later', utc.scheduler.preview('eu') === T('2026-03-10T09:00:00Z'), iso(utc.scheduler.preview('eu')))

  const bare = fixture({ timeZone: 'Asia/Shanghai' })
  bare.at(T('2026-06-01T00:00:00Z'))
  bare.scheduler.create({ chatKey: privateChat, at: '2026-06-02 09:00', text: 'naked', id: 'naked' })
  check('a bare "YYYY-MM-DD HH:MM" is read in the configured zone', bare.scheduler.preview('naked') === T('2026-06-02T01:00:00Z'), iso(bare.scheduler.preview('naked')))
  const explicit = fixture({ timeZone: 'Asia/Shanghai' })
  explicit.at(T('2026-06-01T00:00:00Z'))
  explicit.scheduler.create({ chatKey: privateChat, at: '2026-06-02T09:00:00+08:00', text: 'offset', id: 'offset' })
  check('an ISO string with an offset is taken literally', explicit.scheduler.preview('offset') === T('2026-06-02T01:00:00Z'), iso(explicit.scheduler.preview('offset')))
  const zulu = fixture({ timeZone: 'Asia/Shanghai' })
  zulu.at(T('2026-06-01T00:00:00Z'))
  zulu.scheduler.create({ chatKey: privateChat, at: '2026-06-02T09:00:00Z', text: 'zulu', id: 'zulu' })
  check('a Z instant is taken literally', zulu.scheduler.preview('zulu') === T('2026-06-02T09:00:00Z'), iso(zulu.scheduler.preview('zulu')))
  const epoch = fixture({ timeZone: 'Asia/Shanghai' })
  epoch.at(T('2026-06-01T00:00:00Z'))
  epoch.scheduler.create({ chatKey: privateChat, at: T('2026-06-03T05:00:00Z'), text: 'ms', id: 'ms' })
  check('an epoch-ms number is accepted as an instant', epoch.scheduler.preview('ms') === T('2026-06-03T05:00:00Z'), iso(epoch.scheduler.preview('ms')))
  check('an unparsable at is refused', Boolean(thrown(() => epoch.scheduler.create({ chatKey: privateChat, at: 'tomish morning', text: 'x' }))))

  // DST: the rule follows the wall clock, so the UTC instant moves by an hour across the jump.
  const ny = fixture({ timeZone: 'America/New_York', at: T('2026-03-05T12:00:00Z') })
  ny.scheduler.create({ chatKey: privateChat, daily: '09:00', text: 'ny', id: 'ny' })
  check('before the jump, 09:00 EST is 14:00Z on the same day', ny.scheduler.preview('ny') === T('2026-03-05T14:00:00Z'), iso(ny.scheduler.preview('ny')))
  ny.at(T('2026-03-05T14:00:01Z'))
  await ny.scheduler.tick(ny.clock.at)
  check('still EST the next day: 03-06 14:00Z', ny.scheduler.preview('ny') === T('2026-03-06T14:00:00Z'), iso(ny.scheduler.preview('ny')))
  ny.at(T('2026-03-06T14:00:01Z'))
  await ny.scheduler.tick(ny.clock.at)
  check('the last pre-jump slot is 03-07 14:00Z', ny.scheduler.preview('ny') === T('2026-03-07T14:00:00Z'), iso(ny.scheduler.preview('ny')))
  ny.at(T('2026-03-07T14:00:01Z'))
  await ny.scheduler.tick(ny.clock.at)
  check('across the spring forward, 09:00 EDT is 13:00Z, not a fixed 24h step', ny.scheduler.preview('ny') === T('2026-03-08T13:00:00Z'), iso(ny.scheduler.preview('ny')))
  const parts = localParts(ny.scheduler.preview('ny'), 'America/New_York')
  check('the resolved instant really reads 09:00 local', parts.hour === 9 && parts.minute === 0 && parts.day === 8, JSON.stringify(parts))
  check('three fires so far, each at 09:00 local, and the UTC hour changed between them', ny.sent.length === 3, JSON.stringify(ny.sent.map(entry => iso(entry.at))))

  // A clock time inside the spring-forward gap: documented as "fires just after the gap".
  const gap = fixture({ timeZone: 'America/New_York', at: T('2026-03-07T14:00:01Z') })
  gap.scheduler.create({ chatKey: privateChat, daily: '02:30', text: 'gap', id: 'gap' })
  const slot = gap.scheduler.preview('gap')
  const gapParts = localParts(slot, 'America/New_York')
  check('a nonexistent 02:30 does not throw and stays on the right calendar day', gapParts.day === 8 && slot > gap.clock.at, iso(slot))
  check('it resolves to 01:30 EST, i.e. BEFORE the gap, contradicting the documented "just after the gap"', gapParts.hour === 1 && gapParts.minute === 30, `resolved to ${String(gapParts.hour).padStart(2, '0')}:${String(gapParts.minute).padStart(2, '0')} local (${iso(slot)})`)
}

console.log('\n5) cross-day and cross-month arithmetic')
{
  const midnight = fixture()
  midnight.at(T('2026-06-01T12:00:00Z'))
  midnight.scheduler.create({ chatKey: privateChat, daily: '00:00', text: 'mid', id: 'mid' })
  check('daily 00:00 crosses to the next calendar day', midnight.scheduler.preview('mid') === T('2026-06-02T00:00:00Z'), iso(midnight.scheduler.preview('mid')))
  const endMonth = fixture()
  endMonth.at(T('2026-01-31T23:30:00Z'))
  endMonth.scheduler.create({ chatKey: privateChat, daily: '00:05', text: 'jan', id: 'jan' })
  check('a day-31 rule rolls into February', endMonth.scheduler.preview('jan') === T('2026-02-01T00:05:00Z'), iso(endMonth.scheduler.preview('jan')))
  const lastDay = fixture()
  lastDay.at(T('2026-05-31T23:59:00Z'))
  lastDay.scheduler.create({ chatKey: privateChat, cron: '59 23 * * *', text: 'eod', id: 'eod' })
  check('the last minute of May is still in May', lastDay.scheduler.preview('eod') === T('2026-06-01T23:59:00Z'), iso(lastDay.scheduler.preview('eod')))
  const weekdayGap = fixture()
  weekdayGap.at(T('2026-06-05T10:00:00Z'))
  weekdayGap.scheduler.create({ chatKey: privateChat, cron: '30 9 * * 1-5', text: 'work', id: 'work' })
  check('a Mon-Fri rule skips the weekend', weekdayGap.scheduler.preview('work') === T('2026-06-08T09:30:00Z'), iso(weekdayGap.scheduler.preview('work')))
}

console.log('\n6) once tasks: fire exactly once, no re-fire after restart')
{
  const once = fixture()
  once.at(T('2026-06-01T11:00:00Z'))
  const created = once.scheduler.create({ chatKey: privateChat, at: '2026-06-01T12:00:00Z', text: 'reminder', id: 'once' })
  check('kind defaults to once for an at-rule', created.kind === 'once', JSON.stringify(created))
  await once.scheduler.tick(T('2026-06-01T11:59:00Z'))
  check('nothing is sent before the slot', once.sent.length === 0, JSON.stringify(once.sent))
  await once.scheduler.tick(T('2026-06-01T12:00:00Z'))
  check('the slot sends exactly one message', once.sent.length === 1 && once.sent[0].text === 'reminder')
  for (let index = 0; index < 5; index += 1) await once.scheduler.tick(T('2026-06-01T12:00:00Z') + (index + 1) * HOUR)
  check('later ticks do not repeat a consumed once-task', once.sent.length === 1, JSON.stringify(once.sent))
  check('the consumed task is disabled, not deleted', once.scheduler.get('once').enabled === false && once.scheduler.list().length === 0, JSON.stringify(once.scheduler.get('once')))

  once.reopen()
  for (let index = 0; index < 3; index += 1) await once.scheduler.tick(T('2026-06-02T00:00:00Z') + index * HOUR)
  check('a restart does not resurrect a fired reminder', once.sent.length === 1, JSON.stringify(once.sent))
  once.scheduler.setEnabled('once', true)
  await once.scheduler.tick(T('2026-06-02T10:00:00Z'))
  check('an explicit re-enable is the only way to fire it again', once.sent.length === 2, JSON.stringify(once.sent.length))

  const stale = fixture()
  stale.at(T('2026-06-10T00:00:00Z'))
  check('an at more than a day in the past is refused', Boolean(thrown(() => stale.scheduler.create({ chatKey: privateChat, at: T('2026-05-01T00:00:00Z'), text: 'old' }))))
  const recent = fixture()
  recent.at(T('2026-06-10T00:00:00Z'))
  recent.scheduler.create({ chatKey: privateChat, at: T('2026-06-09T20:00:00Z'), text: 'catchup', id: 'catchup' })
  await recent.scheduler.tick(recent.clock.at)
  check('a slightly-past at is honoured once rather than dropped', recent.sent.filter(entry => entry.text === 'catchup').length === 1)
}

console.log('\n7) intervals: a long downtime collapses into one send, never a burst')
{
  const every = fixture()
  every.at(T('2026-06-01T08:00:00Z'))
  every.scheduler.create({ chatKey: privateChat, every: 30, text: 'poll', id: 'poll' })
  check('an interval task is anchored to creation', every.scheduler.preview('poll') === T('2026-06-01T08:30:00Z'), iso(every.scheduler.preview('poll')))
  const composed = fixture()
  composed.at(T('2026-06-01T08:00:00Z'))
  composed.scheduler.create({ chatKey: privateChat, every: { minutes: 5, hours: 1 }, text: 'mix', id: 'mix' })
  check('{minutes,hours} composes to 65 minutes', composed.scheduler.preview('mix') === T('2026-06-01T09:05:00Z'), iso(composed.scheduler.preview('mix')))

  await every.scheduler.tick(T('2026-06-01T18:00:00Z'))
  check('ten hours of downtime produce exactly one send', every.sent.length === 1, JSON.stringify(every.sent.map(entry => iso(entry.at))))
  check('the next slot is measured from the attempt, not from history', every.scheduler.preview('poll') === T('2026-06-01T18:30:00Z'), iso(every.scheduler.preview('poll')))
  every.reopen()
  await every.scheduler.tick(T('2026-06-02T06:00:00Z'))
  check('a restart after downtime still sends once, not the whole backlog', every.sent.length === 2, JSON.stringify(every.sent.length))
  check('and the cadence stays anchored to the attempt', every.scheduler.preview('poll') === T('2026-06-02T06:30:00Z'), iso(every.scheduler.preview('poll')))

  const cronCatchUp = fixture()
  cronCatchUp.at(T('2026-06-01T00:00:00Z'))
  cronCatchUp.scheduler.create({ chatKey: privateChat, cron: '0 * * * *', text: 'hourly', id: 'hourly' })
  await cronCatchUp.scheduler.tick(T('2026-06-03T05:00:00Z'))
  check('a cron rule that missed 53 slots sends once', cronCatchUp.sent.length === 1, JSON.stringify(cronCatchUp.sent.length))
  check('and resumes on the next real slot', cronCatchUp.scheduler.preview('hourly') === T('2026-06-03T06:00:00Z'), iso(cronCatchUp.scheduler.preview('hourly')))
}

console.log('\n8) quietHours: tz-relative, honoured by every rule kind, and never a bypass')
{
  // A rule with matches on both sides of the window: only the ones inside it may be skipped. A rule
  // whose every match is inside the window is refused instead (see alwaysQuiet below).
  const pushed = fixture()
  pushed.at(T('2026-06-01T01:00:00Z'))
  pushed.scheduler.create({ chatKey: privateChat, cron: '0 2,3,4 * * *', quietHours: '02:00-04:00', text: 'q', id: 'q' })
  check('cron slots inside the window are skipped to its end', pushed.scheduler.preview('q') === T('2026-06-01T04:00:00Z'), iso(pushed.scheduler.preview('q')))
  pushed.at(T('2026-06-01T04:00:01Z'))
  await pushed.scheduler.tick(pushed.clock.at)
  check('the pushed slot is the one that fires', pushed.sent.length === 1 && pushed.sent[0].at === T('2026-06-01T04:00:01Z'), JSON.stringify(pushed.sent))
  check('the following day is pushed the same way', pushed.scheduler.preview('q') === T('2026-06-02T04:00:00Z'), iso(pushed.scheduler.preview('q')))

  const wrapped = fixture()
  wrapped.at(T('2026-06-01T12:00:00Z'))
  wrapped.scheduler.create({ chatKey: privateChat, cron: '0 8,23 * * *', quietHours: '22:00-08:00', text: 'wrap', id: 'wrap' })
  check('a 23:00 slot inside a window that wraps past midnight resolves to 08:00 the next morning', wrapped.scheduler.preview('wrap') === T('2026-06-02T08:00:00Z'), iso(wrapped.scheduler.preview('wrap')))

  const cnEdge = fixture({ timeZone: 'Asia/Shanghai' })
  cnEdge.at(T('2026-06-01T00:00:00Z'))
  cnEdge.scheduler.create({ chatKey: privateChat, cron: '30 9 * * *', quietHours: '09:00-09:30', text: 'cnq', id: 'cnq' })
  check('the window edge is computed in the configured zone: 09:30 Shanghai is 01:30Z', cnEdge.scheduler.preview('cnq') === T('2026-06-01T01:30:00Z'), iso(cnEdge.scheduler.preview('cnq')))
  const utcEdge = fixture({ timeZone: 'UTC' })
  utcEdge.at(T('2026-06-01T00:00:00Z'))
  utcEdge.scheduler.create({ chatKey: privateChat, cron: '30 9 * * *', quietHours: '09:00-09:30', text: 'uq', id: 'uq' })
  check('the same rule under UTC fires eight hours later, so the host zone is not being used', utcEdge.scheduler.preview('uq') === T('2026-06-01T09:30:00Z'), iso(utcEdge.scheduler.preview('uq')))
  const cnSkip = fixture({ timeZone: 'Asia/Shanghai' })
  cnSkip.at(T('2026-06-01T00:00:00Z'))
  cnSkip.scheduler.create({ chatKey: privateChat, cron: '0 9,10 * * *', quietHours: '09:00-09:30', text: 'cns', id: 'cns' })
  check('a match inside the window is skipped to the next one, in the configured zone', cnSkip.scheduler.preview('cns') === T('2026-06-01T02:00:00Z'), iso(cnSkip.scheduler.preview('cns')))
  const dailyInQuiet = fixture({ timeZone: 'Asia/Shanghai' })
  dailyInQuiet.at(T('2026-06-01T00:00:00Z'))
  const refused = thrown(() => dailyInQuiet.scheduler.create({ chatKey: privateChat, daily: '09:00', quietHours: '09:00-09:30', text: 'x' }))
  check('a daily rule whose only instant sits in the window is refused, not left to never fire', /no future slot/.test(String(refused)), String(refused))

  const onceQuiet = fixture()
  onceQuiet.at(T('2026-06-01T00:00:00Z'))
  onceQuiet.scheduler.create({ chatKey: privateChat, at: T('2026-06-01T02:30:00Z'), quietHours: '02:00-04:00', text: 'onceq', id: 'onceq' })
  await onceQuiet.scheduler.tick(T('2026-06-01T02:30:00Z'))
  check('an at-task inside the window waits for it instead of shouting', onceQuiet.sent.length === 0, JSON.stringify(onceQuiet.sent))
  await onceQuiet.scheduler.tick(T('2026-06-01T04:00:00Z'))
  check('and fires once the window ends', onceQuiet.sent.length === 1, JSON.stringify(onceQuiet.sent))

  const everyQuiet = fixture()
  everyQuiet.at(T('2026-06-01T08:00:00Z'))
  everyQuiet.scheduler.create({ chatKey: privateChat, every: 30, quietHours: '09:00-10:00', text: 'everyq', id: 'everyq' })
  await everyQuiet.scheduler.tick(T('2026-06-01T08:30:00Z'))
  check('the first interval slot outside the window still sends', everyQuiet.sent.length === 1, JSON.stringify(everyQuiet.sent))
  await everyQuiet.scheduler.tick(T('2026-06-01T09:00:00Z'))
  await everyQuiet.scheduler.tick(T('2026-06-01T09:30:00Z'))
  check('an interval task honours quietHours while the window is open', everyQuiet.sent.length === 1, JSON.stringify(everyQuiet.sent.map(entry => iso(entry.at))))
  await everyQuiet.scheduler.tick(T('2026-06-01T10:00:00Z'))
  check('and resumes as soon as the window ends', everyQuiet.sent.length === 2, JSON.stringify(everyQuiet.sent.map(entry => iso(entry.at))))
  check('no interval send ever landed inside the window', everyQuiet.sent.every(entry => {
    const p = localParts(entry.at, 'UTC')
    return !(p.hour * 60 + p.minute >= 9 * 60 && p.hour * 60 + p.minute < 10 * 60)
  }), JSON.stringify(everyQuiet.sent.map(entry => iso(entry.at))))

  // A send deferred by the limiter must not be allowed to surface inside the window either.
  const deferred = fixture({ limits: { perChatPerHour: 1 } })
  deferred.at(T('2026-06-01T08:00:00Z'))
  deferred.scheduler.create({ chatKey: privateChat, every: 30, quietHours: '09:00-10:00', text: 'A', id: 'A' })
  deferred.scheduler.create({ chatKey: privateChat, every: 30, quietHours: '09:00-10:00', text: 'B', id: 'B' })
  await deferred.scheduler.tick(T('2026-06-01T08:30:00Z'))
  check('the per-chat quota lets exactly one of the two through', deferred.sent.length === 1, JSON.stringify(deferred.sent.map(entry => entry.text)))
  check('and holds the other back to a retry inside the quiet window', /rate limited/.test(String(deferred.scheduler.get('B').lastError)), JSON.stringify(deferred.scheduler.get('B')))
  await deferred.scheduler.tick(T('2026-06-01T09:30:00Z'))
  check('a rate-limit retry is not allowed to land inside quietHours', deferred.sent.length === 1, JSON.stringify(deferred.sent.map(entry => iso(entry.at))))
  await deferred.scheduler.tick(T('2026-06-01T10:00:00Z'))
  check('the deferred work resumes when the window closes', deferred.sent.length === 2, JSON.stringify(deferred.sent.map(entry => [entry.text, iso(entry.at)])))
  check('no deferred send landed inside the window either', deferred.sent.every(entry => {
    const p = localParts(entry.at, 'UTC')
    return !(p.hour * 60 + p.minute >= 9 * 60 && p.hour * 60 + p.minute < 10 * 60)
  }), JSON.stringify(deferred.sent.map(entry => iso(entry.at))))

  const alwaysQuiet = fixture()
  alwaysQuiet.at(T('2026-06-01T00:00:00Z'))
  const impossible = thrown(() => alwaysQuiet.scheduler.create({ chatKey: privateChat, cron: '30 3 * * *', quietHours: '02:00-04:00', text: 'never' }))
  check('a rule that can never escape its window is refused at creation', /no future slot/.test(impossible ?? ''), String(impossible))
}

console.log('\n9) permissions: an unauthorised chat never receives a proactive message')
{
  const notAllowed = fixture({ allow: chatKey => chatKey === privateChat })
  notAllowed.at(T('2026-06-01T08:00:00Z'))
  check('create() refuses a chatKey outside the allowlist', Boolean(thrown(() => notAllowed.scheduler.create({ chatKey: groupChat, cron: '0 9 * * *', text: 'shout' }))))
  check('the refusal names the offending chat', /not allowed to receive proactive/.test(String(thrown(() => notAllowed.scheduler.create({ chatKey: groupChat, every: 10, text: 'shout' })))))
  check('nothing was registered for the refused chat', notAllowed.scheduler.stats().tasks === 0, JSON.stringify(notAllowed.scheduler.stats()))

  const allowed = new Set([privateChat])
  const revoked = fixture({ allow: chatKey => allowed.has(chatKey) })
  revoked.at(T('2026-06-01T08:00:00Z'))
  revoked.scheduler.create({ chatKey: privateChat, at: T('2026-06-01T09:00:00Z'), text: 'revoked mid-flight', id: 'gone' })
  // Permission is re-checked when sending, because allowlist entries get revoked.
  allowed.delete(privateChat)
  await revoked.scheduler.tick(T('2026-06-01T09:00:00Z'))
  check('a chat revoked after creation is refused at send time', revoked.sent.length === 0, JSON.stringify(revoked.sent))
  check('the refusal is counted and logged, not silent', revoked.scheduler.stats().denied >= 1 && revoked.logger.lines.warn.some(line => /not allowed for a proactive send/.test(line)), JSON.stringify(revoked.scheduler.stats()))
  check('a denied once-task is disabled', revoked.scheduler.list({ includeDisabled: true }).some(task => task.id === 'gone' && task.enabled === false))
  check('the denial is visible on the task itself', /not in the allowlist/.test(String(revoked.scheduler.get('gone').lastError)), JSON.stringify(revoked.scheduler.get('gone')))

  const caps = { proactive: true }
  const lost = fixture({ capabilities: caps })
  lost.at(T('2026-06-01T08:00:00Z'))
  lost.scheduler.create({ chatKey: privateChat, at: T('2026-06-01T09:00:00Z'), text: 'platform lost proactive', id: 'flip' })
  caps.proactive = false
  await lost.scheduler.tick(T('2026-06-01T09:00:00Z'))
  check('a platform that lost the proactive capability mid-life is blocked at send time', lost.sent.length === 0 && lost.scheduler.stats().denied >= 1, JSON.stringify(lost.scheduler.stats()))

  const noCaps = fixture({ capabilities: { proactive: false, quote: true } })
  check('capabilities.proactive false blocks creation', /cannot send proactively/.test(String(thrown(() => noCaps.scheduler.create({ chatKey: privateChat, every: 10, text: 'x' })))))
  const emptyCaps = fixture({ capabilities: {} })
  check('a capability map without proactive also blocks creation', Boolean(thrown(() => emptyCaps.scheduler.create({ chatKey: privateChat, every: 10, text: 'x' }))))
  const bareRun = fixture({ capabilities: undefined })
  bareRun.at(T('2026-06-01T08:00:00Z'))
  const ungated = thrown(() => bareRun.scheduler.create({ chatKey: privateChat, at: T('2026-06-01T08:00:00Z'), text: 'ungated', id: 'ungated' }))
  check('capabilities are optional today: omitting the map skips the gate (wiring hazard)', !ungated, String(ungated))
  await bareRun.scheduler.tick(T('2026-06-01T08:00:00Z'))
  check('so an un-gated scheduler really would send', bareRun.sent.length === 1, JSON.stringify(bareRun.sent))
}

console.log('\n10) limits: at-most-n per chat per hour, and a reservation survives a failing send')
{
  const burst = fixture()
  burst.at(T('2026-06-01T09:00:00Z'))
  for (let index = 0; index < 6; index += 1) {
    burst.scheduler.create({ chatKey: privateChat, at: T('2026-06-01T09:00:00Z'), text: `msg${index}`, id: `b${index}` })
  }
  const summary = await burst.scheduler.tick(T('2026-06-01T09:00:00Z'))
  check('the default 4/hour per-chat cap holds', burst.sent.length === 4, JSON.stringify(burst.sent.map(entry => entry.text)))
  check('the rest are reported as blocked, with a reason', summary.blocked === 2 && burst.scheduler.stats().blocked === 2, JSON.stringify(summary))
  check('a blocked task says why', /per-chat 4\/hour/.test(String(burst.scheduler.get('b4')?.lastError)), JSON.stringify(burst.scheduler.get('b4')?.lastError))
  const later = await burst.scheduler.tick(T('2026-06-01T09:01:00Z'))
  check('the retry is deferred, not crammed into the same minute', later.blocked >= 1 && burst.sent.length === 4, JSON.stringify({ later, sent: burst.sent.length }))
  await burst.scheduler.tick(T('2026-06-01T10:00:00Z'))
  check('once the window frees, the held task sends', burst.sent.length > 4, JSON.stringify(burst.sent.map(entry => iso(entry.at))))

  const globalFix = fixture({ limits: { globalPerMinute: 2 } })
  globalFix.at(T('2026-06-01T09:00:00Z'))
  for (let index = 0; index < 4; index += 1) {
    globalFix.scheduler.create({ chatKey: `onebot11:private:${index}`, at: T('2026-06-01T09:00:00Z'), text: `g${index}`, id: `g${index}` })
  }
  const globalRun = await globalFix.scheduler.tick(T('2026-06-01T09:00:00Z'))
  check('the global per-minute cap spans chats', globalFix.sent.length === 2 && globalRun.blocked === 2, JSON.stringify({ sent: globalFix.sent.length, globalRun }))

  const zero = fixture({ limits: { perChatPerHour: 0 } })
  zero.at(T('2026-06-01T09:00:00Z'))
  zero.scheduler.create({ chatKey: privateChat, at: T('2026-06-01T09:00:00Z'), text: 'nope', id: 'z' })
  const zeroRun = await zero.scheduler.tick(T('2026-06-01T09:00:00Z'))
  check('a per-chat limit of 0 closes that lane without throwing', zero.sent.length === 0 && zeroRun.blocked >= 1, JSON.stringify({ zeroRun, stats: zero.scheduler.stats() }))
  const zeroGlobal = fixture({ limits: { globalPerMinute: 0 } })
  zeroGlobal.at(T('2026-06-01T09:00:00Z'))
  zeroGlobal.scheduler.create({ chatKey: privateChat, at: T('2026-06-01T09:00:00Z'), text: 'nope', id: 'zg' })
  const zeroGlobalRun = await zeroGlobal.scheduler.tick(T('2026-06-01T09:00:00Z'))
  check('a global limit of 0 closes that lane without throwing either', zeroGlobal.sent.length === 0 && zeroGlobalRun.blocked >= 1, JSON.stringify(zeroGlobalRun))

  const failing = fixture({ limits: { perChatPerHour: 1 }, sender: async () => { throw new Error('gateway 500') } })
  failing.at(T('2026-06-01T09:00:00Z'))
  failing.scheduler.create({ chatKey: privateChat, cron: '*/5 * * * *', text: 'boom', id: 'f' })
  check('a cron task created at 09:00 is due at 09:05, not at its own creation instant', failing.scheduler.preview('f') === T('2026-06-01T09:05:00Z'), iso(failing.scheduler.preview('f')))
  const firstRun = await failing.scheduler.tick(T('2026-06-01T09:05:00Z'))
  check('a send failure is counted in the tick summary and given a diagnostic ref', firstRun.failed === 1 && firstRun.refs.length === 1, JSON.stringify(firstRun))
  check('the failure reason is visible on the task', /gateway 500/.test(String(failing.scheduler.get('f').lastError)), JSON.stringify(failing.scheduler.get('f')))
  check('the slot is consumed by the attempt, so a hard failure is not retried every tick', failing.scheduler.preview('f') === T('2026-06-01T09:10:00Z'), iso(failing.scheduler.preview('f')))
  const secondRun = await failing.scheduler.tick(T('2026-06-01T09:06:00Z'))
  check('nothing at all is attempted between two periods', secondRun.fired === 0 && secondRun.failed === 0 && secondRun.blocked === 0, JSON.stringify(secondRun))
  const thirdRun = await failing.scheduler.tick(T('2026-06-01T09:10:00Z'))
  check('the failed attempt spent the quota, so the next slot is held back', thirdRun.blocked === 1, JSON.stringify(thirdRun))
  check('no message ever left the process on failure', failing.sent.length === 0)

  const storm = fixture({ limits: { perChatPerHour: 100, globalPerMinute: 100 } })
  storm.at(T('2026-06-01T09:00:00Z'))
  storm.scheduler.create({ chatKey: privateChat, every: 1, text: 'spam', id: 'spam' })
  for (let minute = 0; minute < 20; minute += 1) await storm.scheduler.tick(T('2026-06-01T09:00:00Z') + minute * MIN)
  check('a one-minute interval sends once per slot, never twice inside one', storm.sent.length === 19, JSON.stringify(storm.sent.map(entry => iso(entry.at))))
}

console.log('\n11) generators: isolated failures, empty answers consume the slot, no retry storm')
{
  const gen = fixture()
  gen.at(T('2026-06-01T08:00:00Z'))
  gen.scheduler.create({ chatKey: privateChat, every: 10, id: 'g', generator: async task => `generated for ${task.chatKey}` })
  await gen.scheduler.tick(T('2026-06-01T08:10:00Z'))
  check('a generator supplies the outbound text', gen.sent.length === 1 && gen.sent[0].text === `generated for ${privateChat}`, JSON.stringify(gen.sent))

  const blank = fixture()
  blank.at(T('2026-06-01T08:00:00Z'))
  blank.scheduler.create({ chatKey: privateChat, every: 10, id: 'blank', generator: async () => '   ' })
  const blankRun = await blank.scheduler.tick(T('2026-06-01T08:10:00Z'))
  check('an empty answer sends nothing but still consumes the slot', blankRun.skipped === 1 && blank.sent.length === 0 && blank.scheduler.preview('blank') === T('2026-06-01T08:20:00Z'), JSON.stringify({ blankRun, next: iso(blank.scheduler.preview('blank')) }))

  let calls = 0
  const broken = fixture({ retryDelayMs: 15 * MIN, maxAttempts: 3 })
  broken.at(T('2026-06-01T08:00:00Z'))
  broken.scheduler.create({ chatKey: privateChat, every: 5, id: 'broken', generator: async () => { calls += 1; throw new Error('tool endpoint down') } })
  for (let minute = 5; minute <= 9; minute += 1) await broken.scheduler.tick(T('2026-06-01T08:00:00Z') + minute * MIN)
  check('a throwing generator is caught and logged with a ref, never propagated', broken.logger.lines.error.some(line => /schedule:generate broken failed/.test(line)) && calls >= 1, JSON.stringify(broken.logger.lines.error))
  check('a failing generator is backed off, not retried on every tick', calls <= 2, `generator called ${calls} times over 5 ticks (one per tick = a retry storm)`)
  check('the failure carries a diagnostic ref like every other handled unit', broken.scheduler.stats().failed >= 1)

  const brokenOnce = fixture({ retryDelayMs: 2 * MIN, maxAttempts: 3 })
  brokenOnce.at(T('2026-06-01T08:00:00Z'))
  let onceCalls = 0
  brokenOnce.scheduler.create({ chatKey: privateChat, at: T('2026-06-01T08:05:00Z'), id: 'gone', generator: async () => { onceCalls += 1; throw new Error('no data') } })
  for (let minute = 5; minute <= 20; minute += 1) await brokenOnce.scheduler.tick(T('2026-06-01T08:00:00Z') + minute * MIN)
  check('a once-task with a broken generator gives up after maxAttempts', onceCalls === 3 && brokenOnce.scheduler.list({ includeDisabled: true }).some(task => task.id === 'gone' && task.enabled === false), `calls=${onceCalls}`)
  check('and the give-up is logged as an error with a ref', brokenOnce.logger.lines.error.some(line => /gave up after/.test(line)), JSON.stringify(brokenOnce.logger.lines.error))

  const store = temp('qq-sched-revive')
  const clock = { at: T('2026-06-01T08:00:00Z') }
  const sent = []
  const logger = captureLog()
  const firstOpts = () => ({
    store, timeZone: 'UTC', capabilities: { proactive: true },
    isAllowed: () => true, sender: async (chatKey, text) => { sent.push({ at: clock.at, chatKey, text }) },
    log: logger.log, now: () => clock.at,
  })
  const first = createScheduler(firstOpts())
  first.create({ chatKey: privateChat, every: 10, id: 'watch', generatorName: 'priceCheck', generator: async () => 'price moved' })
  clock.at = T('2026-06-01T08:10:00Z')
  await first.tick(clock.at)
  check('a generator task fires before the restart', sent.length === 1 && sent[0].at === T('2026-06-01T08:10:00Z'), JSON.stringify(sent))
  const revived = createScheduler({ ...firstOpts(), revive: task => async () => `revived:${task.generatorName}` })
  clock.at = T('2026-06-01T08:20:00Z')
  await revived.tick(clock.at)
  check('revive() re-attaches a persisted generator by name', sent.length === 2 && sent[1].text === 'revived:priceCheck', JSON.stringify(sent))
  const orphan = createScheduler({ ...firstOpts() })
  clock.at = T('2026-06-01T08:30:00Z')
  const orphanRun = await orphan.tick(clock.at)
  check('a persisted generator without revive() is skipped, not sent as empty', orphanRun.fired === 0, JSON.stringify(orphanRun))
}

console.log('\n12) persistence: restart, corrupt file, atomic write')
{
  const box = fixture()
  box.at(T('2026-06-01T08:00:00Z'))
  box.scheduler.create({ chatKey: privateChat, cron: '0 9 * * *', quietHours: '08:30-09:00', text: 'kept', id: 'keep1' })
  box.scheduler.create({ chatKey: groupChat, every: 45, text: 'kept too', id: 'keep2' })
  box.scheduler.create({ chatKey: privateChat, at: T('2026-06-01T12:00:00Z'), text: 'once later', id: 'keep3' })
  const file = path.join(box.store, 'schedule.json')
  check('the store is a single readable JSON document', existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).tasks.length === 3)
  check('the store records the zone it was written in', JSON.parse(readFileSync(file, 'utf8')).timeZone === 'UTC')
  const before = { keep1: box.scheduler.preview('keep1'), keep2: box.scheduler.preview('keep2'), keep3: box.scheduler.preview('keep3') }
  box.reopen()
  const after = { keep1: box.scheduler.preview('keep1'), keep2: box.scheduler.preview('keep2'), keep3: box.scheduler.preview('keep3') }
  check('every task survives a restart with the same next slot', JSON.stringify(before) === JSON.stringify(after), JSON.stringify({ before, after }))
  check('cron text, interval and quiet window are restored', box.scheduler.get('keep1').schedule === 'cron "0 9 * * *"' && box.scheduler.get('keep1').quietHours === '08:30-09:00' && box.scheduler.get('keep2').schedule === 'every 45 min', JSON.stringify(box.scheduler.list()))
  check('the reopened store still counts three tasks', box.scheduler.stats().tasks === 3, JSON.stringify(box.scheduler.stats()))
  box.at(T('2026-06-01T09:00:00Z'))
  await box.scheduler.tick(box.clock.at)
  check('restored tasks actually fire after a restart', box.sent.length === 2, JSON.stringify(box.sent.map(entry => [entry.chatKey, entry.text])))

  const corrupt = fixture()
  const corruptFile = path.join(corrupt.store, 'schedule.json')
  writeFileSync(corruptFile, '{ "tasks": [ {"id": "half', 'utf8')
  corrupt.reopen()
  check('a truncated JSON store does not crash the scheduler', corrupt.scheduler.stats().tasks === 0, JSON.stringify(corrupt.scheduler.stats()))
  check('the corruption is counted and reported', corrupt.scheduler.stats().corruptReads >= 1 && corrupt.logger.lines.warn.some(line => /not valid JSON/.test(line)), JSON.stringify(corrupt.logger.lines.warn))
  const backup = corrupt.dirEntries().find(name => name.startsWith('schedule.corrupt-'))
  check('the unreadable copy is kept for diagnosis', Boolean(backup) && readFileSync(path.join(corrupt.store, backup), 'utf8').includes('"tasks"'), JSON.stringify(corrupt.dirEntries()))
  check('the live store is empty rather than half-parsed', corrupt.scheduler.list().length === 0)
  corrupt.at(T('2026-06-01T08:00:00Z'))
  corrupt.scheduler.create({ chatKey: privateChat, at: T('2026-06-01T09:00:00Z'), text: 'fresh', id: 'fresh' })
  check('a recovered scheduler can still create and save', JSON.parse(readFileSync(corruptFile, 'utf8')).tasks.length === 1)

  const wrongShape = fixture()
  writeFileSync(path.join(wrongShape.store, 'schedule.json'), JSON.stringify({ version: 1, tasks: 'not-an-array' }), 'utf8')
  check('a store with a non-array tasks field starts empty', wrongShape.reopen().stats().tasks === 0)
  const junkRows = fixture()
  writeFileSync(path.join(junkRows.store, 'schedule.json'), JSON.stringify({
    version: 1,
    tasks: [
      null,
      { id: 'noChatKey', cron: '0 9 * * *' },
      { id: 'noText', chatKey: privateChat, cron: '0 9 * * *' },
      { id: 'badCron', chatKey: privateChat, cron: '0 9 * * MON' },
      { id: 'noRule', chatKey: privateChat, text: 'x' },
      { id: 'good', chatKey: privateChat, cron: '0 9 * * *', text: 'x' },
    ],
  }), 'utf8')
  const loaded = junkRows.reopen()
  check('a row that is not a task never becomes a live task', loaded.list().map(task => task.id).includes('good'), JSON.stringify(loaded.list()))
  check('an unreadable rule is kept but disabled', loaded.list({ includeDisabled: true }).some(task => task.id === 'badCron' && task.enabled === false), JSON.stringify(loaded.list({ includeDisabled: true })))
  check('a task with no rule is disabled too', loaded.list({ includeDisabled: true }).some(task => task.id === 'noRule' && task.enabled === false))
  check('a ruleless task must not become a per-tick sender', loaded.list().every(task => task.id !== 'noRule'), JSON.stringify(loaded.list().map(task => task.id)))
  check('the good task survives its broken neighbours', loaded.stats().tasks === 4 && loaded.list().length === 2, JSON.stringify(loaded.stats()))
  junkRows.at(T('2026-06-01T09:00:00Z'))
  for (let index = 0; index < 5; index += 1) await junkRows.scheduler.tick(T('2026-06-01T09:00:00Z') + index * MIN)
  check('a disabled or ruleless task sends nothing on repeated ticks', junkRows.sent.every(entry => entry.text === 'x'), JSON.stringify(junkRows.sent))

  const limiter = fixture({ limits: { perChatPerHour: 2 } })
  limiter.at(T('2026-06-01T09:00:00Z'))
  for (let index = 0; index < 2; index += 1) limiter.scheduler.create({ chatKey: privateChat, at: T('2026-06-01T09:00:00Z'), text: `s${index}`, id: `s${index}` })
  await limiter.scheduler.tick(T('2026-06-01T09:00:00Z'))
  check('two sends clear the small quota', limiter.sent.length === 2)
  limiter.reopen()
  limiter.scheduler.create({ chatKey: privateChat, at: T('2026-06-01T09:00:00Z'), text: 'after restart', id: 'late' })
  await limiter.scheduler.tick(T('2026-06-01T09:10:00Z'))
  check('the send history survives a restart, so a crash cannot re-shout', limiter.sent.length === 2, JSON.stringify(limiter.sent.map(entry => entry.text)))
  check('recentSends is persisted', JSON.parse(readFileSync(path.join(limiter.store, 'schedule.json'), 'utf8')).recentSends.length >= 2)

  const tmpFiles = fixture()
  tmpFiles.at(T('2026-06-01T08:00:00Z'))
  for (let index = 0; index < 5; index += 1) {
    tmpFiles.scheduler.create({ chatKey: privateChat, cron: `0 ${9 + index} * * *`, text: `t${index}`, id: `t${index}` })
    await tmpFiles.scheduler.tick(T('2026-06-01T12:00:00Z'))
  }
  check('no temp file is ever left behind by an atomic write', tmpFiles.dirEntries().filter(name => name.includes('tmp')).length === 0, JSON.stringify(tmpFiles.dirEntries()))
  check('the store is valid JSON after every save', JSON.parse(readFileSync(path.join(tmpFiles.store, 'schedule.json'), 'utf8')).tasks.length === 5)

  const nestedRoot = temp('qq-sched-nested')
  const deepStore = path.join(nestedRoot, 'a', 'b')
  const deepError = thrown(() => {
    const nested = createScheduler({ store: deepStore, sender: async () => {}, isAllowed: () => true, log: captureLog().log, now: () => T('2026-06-01T08:00:00Z') })
    nested.create({ chatKey: privateChat, cron: '0 9 * * *', text: 'deep', id: 'deep' })
  })
  check('a store several directories deep is created on demand', !deepError && existsSync(path.join(deepStore, 'schedule.json')), String(deepError))
}

console.log('\n13) pump hygiene: overlapping ticks, task listing, removal')
{
  let release
  const gate = new Promise(resolve => { release = resolve })
  const slowSends = []
  const slow = fixture({ sender: async (chatKey, text) => { await gate; slowSends.push({ chatKey, text }) } })
  slow.at(T('2026-06-01T08:00:00Z'))
  slow.scheduler.create({ chatKey: privateChat, every: 10, text: 'slow', id: 'slow' })
  const running = slow.scheduler.tick(T('2026-06-01T08:10:00Z'))
  const overlap = await slow.scheduler.tick(T('2026-06-01T08:10:01Z'))
  check('a second tick while one is in flight does nothing', overlap.inFlight === true && overlap.fired === 0, JSON.stringify(overlap))
  check('the in-flight send has not recorded anything yet', slowSends.length === 0)
  release()
  await running
  check('the awaited tick did complete its send once the send settled', slowSends.length === 1, JSON.stringify(slowSends))
  const again = await slow.scheduler.tick(T('2026-06-01T08:10:02Z'))
  check('the pump resumes and does not double-send the settled slot', again.fired === 0 && slowSends.length === 1, JSON.stringify({ again, sends: slowSends.length }))
  check('and the next slot is a full period after the attempt', slow.scheduler.preview('slow') === T('2026-06-01T08:20:00Z'), iso(slow.scheduler.preview('slow')))

  const listing = fixture()
  listing.at(T('2026-06-01T08:00:00Z'))
  listing.scheduler.create({ chatKey: privateChat, cron: '0 9 * * *', text: 'a', id: 'later' })
  listing.scheduler.create({ chatKey: privateChat, cron: '0 10 * * *', text: 'b', id: 'noRule2' })
  listing.scheduler.create({ chatKey: groupChat, every: 20, text: 'c', id: 'group' })
  check('list() sorts by next slot', listing.scheduler.list().map(task => task.id).join(',') === 'group,later,noRule2', JSON.stringify(listing.scheduler.list().map(task => [task.id, task.nextAt])))
  check('list({chatKey}) filters to one chat', listing.scheduler.list({ chatKey: groupChat }).length === 1)
  const view = listing.scheduler.get('later')
  check('a public task exposes ISO stamps, not raw ms', typeof view.nextAt === 'string' && view.nextAt.endsWith('Z'), JSON.stringify(view))
  check('a public task never leaks a generator function', !('generator' in view) && !('text' in view), JSON.stringify(Object.keys(view)))
  check('remove() deletes and persists', listing.scheduler.remove('group') === true && listing.reopen().stats().tasks === 2)
  check('remove() of an unknown id is false, not a throw', listing.scheduler.remove('nope') === false)
  check('setEnabled(false) stops a repeat task from firing', listing.scheduler.setEnabled('later', false) === true)
  const afterDisable = await listing.scheduler.tick(T('2026-06-01T09:00:00Z'))
  check('a disabled task is skipped by the pump', afterDisable.fired === 0 && listing.sent.length === 0, JSON.stringify({ afterDisable, sent: listing.sent.length }))
  check('stats() reports the zone and the counters', listing.scheduler.stats().timeZone === 'UTC' && typeof listing.scheduler.stats().fired === 'number')
  check('preview() of an unknown id is null', listing.scheduler.preview('nope') === null)
  const stop = listing.scheduler.start({ intervalMs: 1000 })
  check('start() returns a stop function and does not hold the process open', typeof stop === 'function')
  stop()
}

console.log(`\nschedule: ${cases} checks, ${failures.length} failed`)
if (failures.length) {
  console.log('failed cases:')
  for (const label of failures) console.log(`  - ${label}`)
  process.exitCode = 1
}
