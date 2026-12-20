// Mutation testing: break the source on purpose and require the suite to go red.
//
//   node scripts/mutation-test.mjs            # all targets
//   node scripts/mutation-test.mjs policy     # one target file group
//
// A green suite proves nothing by itself. If a semantic change to the code does not fail a test, that
// behaviour is not covered no matter how many checks the file counts. Surviving mutants are reported;
// they are the honest measure of the suite's strength.
import { readFileSync, writeFileSync, mkdirSync, rmSync, cpSync, mkdtempSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

// Each mutation is a real behaviour change, not a syntax break: comparisons flipped, guards removed,
// clamps dropped, off-by-one. `file` + `find` must exist verbatim, otherwise the mutant is reported
// invalid rather than silently skipped.
const MUTATIONS = [
  { group: 'policy', file: 'qq-bot/policy.mjs', find: 'if (seen.has(key)) return { wake: false, reason: \'duplicate\'', replace: 'if (false) return { wake: false, reason: \'duplicate\'' , note: 'dedupe disabled' },
  { group: 'policy', file: 'qq-bot/policy.mjs', find: 'Math.max(0, Math.min(LISTEN_MAX_MINUTES, parsed))', replace: 'parsed', note: 'listen clamp removed' },
  { group: 'policy', file: 'qq-bot/policy.mjs', find: 'if (list.length > BUFFER_LIMIT) list.splice(0, list.length - BUFFER_LIMIT)', replace: '', note: 'buffer bound removed' },
  { group: 'policy', file: 'qq-bot/policy.mjs', find: 'const backoff = Math.min(maxCooldownMs, Math.max(1000, previous * 2))', replace: 'const backoff = 1000', note: 'cooldown growth removed' },
  { group: 'policy', file: 'qq-bot/policy.mjs', find: 'if (selfUin && sender === selfUin)', replace: 'if (false)', note: 'self-echo filter removed' },
  { group: 'outbound', file: 'qq-bot/outbound.mjs', find: 'return roots.some(root => {', replace: 'return true || roots.some(root => {', note: 'media-root confinement removed' },
  { group: 'outbound', file: 'qq-bot/outbound.mjs', find: 'if (type === \'text\') {', replace: 'if (false) {', note: 'inbound text extraction removed' },
  { group: 'outbound', file: 'qq-bot/outbound.mjs', find: 'if (kind === \'image\' || kind === \'voice\' || kind === \'video\' || kind === \'file\') {', replace: 'if (false) {', note: 'media directive kinds no longer parsed' },
  { group: 'chunk', file: 'qq-bot/chunk.mjs', find: 'const room = Math.max(0, limit - size)', replace: 'const room = Math.max(0, limit * 4 - size)', note: 'chunk cap widened' },
  { group: 'chunk', file: 'qq-bot/chunk.mjs', find: 'if (segment.type !== \'text\') { push(segment); continue }', replace: 'if (segment.type === \'__never__\') { push(segment); continue }', note: 'media segments no longer passthrough' },
  { group: 'relay', file: 'qq-bot/qq_relay.mjs', find: 'if (!token) return reply(503', replace: 'if (false) return reply(503', note: 'fail-closed 503 removed' },
  { group: 'relay', file: 'qq-bot/qq_relay.mjs', find: 'if (!allowFrom.has(chatKey) && !(matched?.entry && matched.entry.permission === \'anyone\'))', replace: 'if (false)', note: 'allowlist gate removed' },
  { group: 'relay', file: 'qq-bot/qq_relay.mjs', find: 'state.usage.skipped += 1', replace: 'state.usage.skipped += 0', note: 'skipped counter neutered' },
  { group: 'relay', file: 'qq-bot/qq_relay.mjs', find: 'const allowance = limiter.check(chatKey)', replace: 'const allowance = { allowed: true }', note: 'rate limiter bypassed' },
  { group: 'schedule', file: 'qq-bot/core/schedule.mjs', find: 'if (!task.everyMs && !task.cronSpec && !task.atMs) { state.corruptReads += 1; task.enabled = false }', replace: 'if (false) { state.corruptReads += 1; task.enabled = false }', note: 'ruleless task stays live and can spam' },
  { group: 'adapter', file: 'qq-bot/adapters/onebot11.mjs', find: 'if (safeEqual(bearer, secret)) return true', replace: 'if (false) return true', note: 'bearer check removed' },
  { group: 'adapter', file: 'qq-bot/adapters/onebot11.mjs', find: 'return safeEqual(given, `sha1=${createHmac(\'sha1\', secret).update(raw).digest(\'hex\')}`)', replace: 'return given.length > 5', note: 'signature no longer verified' },
  { group: 'commands', file: 'qq-bot/core/commands.mjs', find: 'if (entry.permission === \'owner\' && !ctx.isOwner)', replace: 'if (false)', note: 'owner permission gate removed' },
  { group: 'commands', file: 'qq-bot/core/commands.mjs', find: 'if (meta.usedBy) return { reply: \'that code was already used.\' }', replace: '', note: 'pairing code single-use removed' },
  { group: 'memory', file: 'qq-bot/core/memory.mjs', find: 'return firstSensitive(text) !== null', replace: 'return false', note: 'secret-storage filter removed' },
  { group: 'telegram', file: 'qq-bot/adapters/telegram.mjs', find: 'if (!given) return false', replace: 'if (!given) return true', note: 'a webhook with no secret header is waved through' },
  { group: 'routes', file: 'qq-bot/core/routes.mjs', find: 'out.length < MAX_CANDIDATES', replace: 'true', note: 'candidate ceiling removed' },
  { group: 'relay', file: 'qq-bot/qq_relay.mjs', find: '    if (!activeAdapter.verifyWebhook) {\n      // 501, not 401', replace: '    if (false) {\n      // 501, not 401', note: 'a pushing transport starts accepting a webhook it cannot authenticate' },
  { group: 'relay', file: 'qq-bot/qq_relay.mjs', find: '    return route(event)\n  }', replace: '    return undefined\n  }', note: 'the HTTP path stops feeding the shared pipeline' },
  { group: 'relay', file: 'qq-bot/qq_relay.mjs', find: '    if (activeAdapter.subscribe) {', replace: '    if (false) {', note: 'subscribing adapters never get a stream' },
  { group: 'relay', file: 'qq-bot/qq_relay.mjs', find: '    if (activeAdapter.poll) {', replace: '    if (false) {', note: 'polling adapters get no driver loop' },
  { group: 'relay', file: 'qq-bot/qq_relay.mjs', find: '  const factory = ADAPTER_FACTORIES[platform]', replace: '  const factory = ADAPTER_FACTORIES.onebot11', note: 'the platform config key is read then ignored' },
  { group: 'relay', file: 'qq-bot/qq_relay.mjs', find: 'if (ids.includes(target)) { state.model.verified = \'listed\'', replace: 'if (true) { state.model.verified = \'listed\'', note: 'the model catalogue stops mattering: any typo validates' },
  { group: 'relay', file: 'qq-bot/qq_relay.mjs', find: '      if (type === \'image\') {', replace: '      if (false) {', note: 'image segments are never captioned' },
  { group: 'relay', file: 'qq-bot/qq_relay.mjs', find: 'const userContent = [texts.length > 1 ? texts.join(\'\\n\') : texts[0], ...mediaNotes]', replace: 'const userContent = [texts.length > 1 ? texts.join(\'\\n\') : texts[0]]', note: 'media notes computed then dropped from the prompt' },
  { group: 'relay', file: 'qq-bot/qq_relay.mjs', find: 'if (!speech?.asrConfigured()) continue', replace: 'if (false) continue', note: 'ASR called without a configured provider' },
  { group: 'relay', file: 'qq-bot/qq_relay.mjs', find: "if (!config.modelProbe) { state.model.verified = 'disabled'", replace: "if (false) { state.model.verified = 'disabled'", note: 'the probe opt-out is ignored' },
  { group: 'relay', file: 'qq-bot/qq_relay.mjs', find: "state.model.verified = 'missing'", replace: "state.model.verified = 'unknown'", note: 'a missing model is downgraded to a shrug' },
  { group: 'satori', file: 'qq-bot/adapters/satori.mjs', find: 'if (!channel || !sender) return null', replace: 'if (false) return null', note: 'address-less events accepted' },
  { group: 'satori', file: 'qq-bot/adapters/satori.mjs', find: 'case \'quote\': onRefused(new Error(\'satori: quoting is not declared as supported by this adapter\')); break', replace: 'case \'quote\': out.push({ type: \'quote\', data: { id: part.id } }); break', note: 'an undeclared capability starts being sent' },
  { group: 'satori', file: 'qq-bot/adapters/satori.mjs', find: '...(key ? { authorization: `Bearer ${key}` } : {})', replace: '', note: 'bearer auth dropped from satori calls' },
  { group: 'policy', file: 'qq-bot/policy.mjs', find: 'const delay = Math.max(0, Math.min(windowMs, sinceFirst))', replace: 'const delay = windowMs', note: 'the maxWait deadline is ignored when scheduling' },
  { group: 'personas', file: 'qq-bot/core/personas.mjs', find: 'if (!isPersonaName(name))', replace: 'if (false)', note: 'persona name validation removed' },
  { group: 'gateway', file: 'scripts/gateway-dialect.mjs', find: "if (vendor.match.test(value)) return key", replace: "if (true) return key", note: 'the first vendor always matches, so every gateway is named something' },
  { group: 'gateway', file: 'scripts/gateway-dialect.mjs', find: "match: /^(lonebot|llonebot|luckylillia|llbot)/i", replace: "match: /^llbot/i", note: 'the legacy LLOneBot marker stops matching the gateway that still sends it' },
  { group: 'gateway', file: 'scripts/gateway-dialect.mjs', find: "signsEvents: known ? known.signsEvents : null", replace: "signsEvents: true", note: 'an unsigned gateway is reported as signing its events' },
  { group: 'gateway', file: 'scripts/gateway-dialect.mjs', find: "if (version.json === null || status.json?.retcode === undefined)", replace: "if (false)", note: 'a proxy answering HTML is classified as a gateway' },
  { group: 'llm', file: 'qq-bot/llm.mjs', find: "blocks.filter(block => block?.type === 'text').map(block => String(block.text ?? ''))", replace: "blocks.map(block => String(block.text ?? block.thinking ?? ''))", note: 'thinking scratchpads leak into the reply' },
  { group: 'llm', file: 'qq-bot/llm.mjs', find: 'if (!parsed.text) {', replace: 'if (false) {', note: 'an empty answer is sent instead of failing closed' },
  { group: 'llm', file: 'qq-bot/llm.mjs', find: "if (llm.authStyle === 'x-dsh-auth-token') headers['x-dsh-auth-token'] = key", replace: "if (false) headers['x-dsh-auth-token'] = key", note: 'the account token header is never sent' },
  { group: 'llm', file: 'qq-bot/llm.mjs', find: "if (last && last.role === role) last.content += '\\n' + text", replace: "if (false) last.content += '\\n' + text", note: 'consecutive same-role messages stop merging' },
  { group: 'llm', file: 'qq-bot/llm.mjs', find: "if (message.role === 'system') { system.push(text); continue }", replace: "if (false) { system.push(text); continue }", note: 'system prompts leak into the messages array' },
  { group: 'llm', file: 'qq-bot/llm.mjs', find: 'if (response.status === 429 || response.status >= 500) {', replace: 'if (response.status >= 500) {', note: '429 stops being retried' },
  { group: 'llm', file: 'qq-bot/llm.mjs', find: "if (error.name === 'AbortError') {", replace: 'if (false) {', note: 'a timeout is no longer reported as a timeout' },
  { group: 'llm', file: 'qq-bot/llm.mjs', find: 'if (llm.apiKeyEnv && process.env[llm.apiKeyEnv]) return process.env[llm.apiKeyEnv]', replace: 'if (false) return process.env[llm.apiKeyEnv]', note: 'the environment stops winning over the inline key' },
  { group: 'relay', file: 'qq-bot/qq_relay.mjs', find: "if (config.llm.api === 'anthropic') {", replace: 'if (false) {', note: 'the anthropic probe skip is removed, so the account token gets sent to /models' },
  { group: 'env', file: 'qq-bot/qq_relay.mjs', find: 'if (process.env[name] !== undefined) continue', replace: 'if (false) continue', note: 'env files overwrite the real environment' },
  { group: 'env', file: 'qq-bot/qq_relay.mjs', find: 'if (seen.has(name)) continue', replace: 'if (false) continue', note: 'the first env file stops winning' },
]

const SUITES = {
  policy: 'tests/policy_test.mjs', outbound: 'tests/outbound_test.mjs', chunk: 'tests/relay_test.mjs',
  relay: 'tests/relay_test.mjs', adapter: 'tests/relay_test.mjs', commands: 'tests/relay_test.mjs',
  memory: 'tests/memory_test.mjs', schedule: 'tests/schedule_test.mjs', telegram: 'tests/telegram_test.mjs',
  routes: 'tests/routes_test.mjs', personas: 'tests/personas_test.mjs', satori: 'tests/satori_test.mjs',
  gateway: 'tests/gateway_test.mjs', llm: 'tests/llm_test.mjs', env: 'tests/env_location_test.mjs',
}

const only = process.argv[2]
const work = mkdtempSync(path.join(os.tmpdir(), 'mutants-'))
try {
  for (const dir of ['qq-bot', 'tests', '.bridge-test', 'scripts']) {
    cpSync(path.join(ROOT, dir), path.join(work, dir), { recursive: true, filter: src => !src.includes('node_modules') || src.includes('.bridge-test') })
  }

  let killed = 0
  let survived = 0
  let invalid = 0
  const survivors = []

  for (const mutation of MUTATIONS) {
    if (only && mutation.group !== only) continue
    const target = path.join(work, mutation.file)
    const raw = readFileSync(target, 'utf8')
    // Normalise before matching. On Windows the working tree is CRLF (core.autocrlf=true) while the
    // repository and CI checkouts are LF, so a pattern containing a newline matched on CI and not locally:
    // the same commit reported different mutant counts on different machines, which then failed the
    // documented-totals check. Patterns are now EOL-agnostic and the file's own ending is preserved.
    const crlf = raw.includes('\r\n')
    const source = crlf ? raw.replace(/\r\n/g, '\n') : raw
    if (!source.includes(mutation.find)) {
      invalid += 1
      console.log(`  INVALID   ${mutation.group}: pattern no longer present — ${mutation.note}`)
      continue
    }
    const mutated = source.replace(mutation.find, mutation.replace)
    writeFileSync(target, crlf ? mutated.replace(/\n/g, '\r\n') : mutated, 'utf8')
    const suite = SUITES[mutation.group]
    const result = spawnSync(process.execPath, [path.join(work, suite)], { cwd: work, encoding: 'utf8', timeout: 120000 })
    const red = result.status !== 0
    writeFileSync(target, raw, 'utf8')
    if (red) { killed += 1; console.log(`  killed    ${mutation.group.padEnd(9)} ${mutation.note}`) }
    else { survived += 1; survivors.push(mutation); console.log(`  SURVIVED  ${mutation.group.padEnd(9)} ${mutation.note}  <- behaviour not covered`) }
  }

  const measured = killed + survived
  console.log(`\nmutants: ${measured} applied, ${killed} killed, ${survived} survived, ${invalid} stale patterns`)
  if (measured) console.log(`kill rate: ${Math.round((killed / measured) * 100)}%`)
  if (survivors.length) {
    console.log('\nsurviving mutants (each is a hole in the suite, not a passing test):')
    survivors.forEach(m => console.log(`  - ${m.group}: ${m.note}`))
  }
  process.exit(survived > 0 ? 1 : 0)
} finally {
  rmSync(work, { recursive: true, force: true })
}
