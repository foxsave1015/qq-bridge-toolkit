// Offline tests for per-chat personas (qq-bot/core/personas.mjs).
//
//   node tests/personas_test.mjs
//
// What has to be proven here, in order of how much it matters: a persona name typed by a stranger cannot
// read a file outside the persona directory; the composed system prompt is nothing but the file body plus
// the caller's own capability note (no agent-framework text can ride into a QQ reply); one bad name or one
// missing file costs a chat its tone of voice and never the reply itself.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { compose, isPersonaName, loadPersonas } from '../qq-bot/core/personas.mjs'

const failures = []
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else { failures.push(label); console.log(`  FAIL ${label} ${detail}`) }
}
const throws = fn => {
  try {
    fn()
    return null
  } catch (error) {
    return error
  }
}

const tmp = mkdtempSync(path.join(os.tmpdir(), 'personas-'))
const dir = path.join(tmp, 'personas')
mkdirSync(dir, { recursive: true })

const BASE_PROMPT = "You answer briefly, in the other person's language.\nNever mention the software you run on."
// BOM and CRLF are on purpose: a persona file is edited by hand, often on Windows.
writeFileSync(path.join(dir, 'base.md'), `\uFEFF---\r\nname: base\r\ndescription: default tone\r\nmodel: qwen-3b\r\nreasoningEffort: none\r\ntemperature: 0.9\r\n---\r\n${BASE_PROMPT}\r\n`)
writeFileSync(path.join(dir, 'sns.md'), '---\nname: sns\ndescription: group voice\ntemperature: 0.4\n---\nKeep group replies under 20 characters.\n')
writeFileSync(path.join(dir, 'plain.md'), 'Just words, no front matter at all.\n')
writeFileSync(path.join(dir, 'empty.md'), '---\nname: empty\ndescription: front matter only\n---\n\n')
writeFileSync(path.join(dir, 'blank.md'), '')
writeFileSync(path.join(dir, 'NOT ALLOWED.md'), 'a stem this module must refuse to use\n')
// Outside the persona directory: reachable only through a traversal bug.
writeFileSync(path.join(tmp, 'outside.md'), 'SECRET MARKER that no persona call may ever return\n')

const warnLog = []
const quiet = { warn: message => warnLog.push(String(message)) }
const personas = loadPersonas(dir, { log: quiet })

console.log('1) the directory loads as a list of metadata, not a dump of prompts')
const listed = personas.list()
check('usable personas are listed, sorted', listed.map(item => item.name).join(',') === 'base,plain,sns', JSON.stringify(listed.map(item => item.name)))
check('list carries no prompt text', listed.every(item => item.prompt === undefined), JSON.stringify(listed[0]))
check('front matter is parsed (BOM + CRLF tolerated)', listed[0].description === 'default tone' && listed[0].model === 'qwen-3b' && listed[0].reasoningEffort === 'none' && listed[0].temperature === 0.9, JSON.stringify(listed[0]))
const plainEntry = listed.find(item => item.name === 'plain')
check('a body-only file still lists with empty metadata', plainEntry.description === '' && plainEntry.model === null && plainEntry.temperature === null, JSON.stringify(plainEntry))
check('a prompt-less file is reported, not hidden', warnLog.some(line => line.includes('empty.md') && line.includes('no prompt body')), JSON.stringify(warnLog))
check('a zero-byte file is reported as empty', warnLog.some(line => line.includes('blank.md') && line.includes('is empty')))
check('a file whose stem is not a name is skipped with the path in the message', warnLog.some(line => line.includes('NOT ALLOWED.md') && line.includes('not a usable persona name')))

console.log('\n2) resolve() returns the body as the system prompt, verbatim')
const base = personas.resolve('base')
check('prompt is exactly the file body', base.prompt === BASE_PROMPT, JSON.stringify(base.prompt))
check('no front matter markers leak into the prompt', !base.prompt.includes('---') && !base.prompt.includes('temperature'))
check('the file path is reported so an operator can fix the right file', base.file === path.join(dir, 'base.md'), base.file)
const sns = personas.resolve('sns')
check('a file with no model keeps model as null (inherit, do not guess)', sns.model === null && sns.reasoningEffort === null, JSON.stringify({ model: sns.model, reasoningEffort: sns.reasoningEffort }))

console.log('\n3) persona names are one character class, so a traversal is unspellable')
for (const bad of ['../outside', '..\\outside', '../personas/base', 'a/b', './base', 'base.md', '...', '', '   ', '中文名', 'sn s', 'a'.repeat(65), '%2e%2e%2foutside', 'sns;rm']) {
  const error = throws(() => personas.resolve(bad))
  check(`refused: ${JSON.stringify(bad)}`, error instanceof Error && /not allowed/.test(error.message), error?.message ?? '(no throw)')
}
check('isPersonaName answers before anything touches the disk', isPersonaName('sns') === true && isPersonaName('../sns') === false && isPersonaName(null) === false)
const leaked = []
for (const attempt of ['../outside', '..\\outside', '%2e%2e%2foutside', 'outside']) {
  const error = throws(() => personas.resolve(attempt))
  if (error && String(error.message).includes('SECRET MARKER')) leaked.push(attempt)
}
check('nothing outside the directory was ever read', leaked.length === 0, JSON.stringify(leaked))
const HERE = path.dirname(fileURLToPath(import.meta.url))
const source = readFileSync(path.join(HERE, '..', 'qq-bot', 'core', 'personas.mjs'), 'utf8')
check('the shared whitelist test is reused, not re-invented', source.includes("import { underRoots } from './media.mjs'"))

console.log('\n4) a missing or unusable file says which file, in the message')
const missing = throws(() => personas.resolve('nope'))
check('missing persona names the exact path', missing instanceof Error && missing.message.includes(path.join(dir, 'nope.md')) && missing.message.includes('has no file'), missing?.message)
const empty = throws(() => personas.resolve('empty'))
check('front-matter-only persona is located by file', empty instanceof Error && empty.message.includes('empty.md') && empty.message.includes('no prompt body'), empty?.message)
const blank = throws(() => personas.resolve('blank'))
check('zero-byte persona is located by file', blank instanceof Error && blank.message.includes('blank.md') && blank.message.includes('is empty'), blank?.message)

console.log('\n5) overrides persist and come back through a fresh load')
check('setDefault returns the stored name', personas.setDefault('base') === 'base')
personas.setForChat('group:9', 'sns')
personas.setForChat('private:111', 'sns')
check('a chat override wins over the default', personas.personaFor('group:9')?.name === 'sns' && personas.personaFor('other:1')?.name === 'base')
const stored = JSON.parse(readFileSync(path.join(dir, 'overrides.json'), 'utf8'))
check('overrides.json holds the default and the chat map', stored.default === 'base' && stored.chats['group:9'] === 'sns' && stored.chats['private:111'] === 'sns', JSON.stringify(stored))
check('the write was atomic: no temp file left behind', readdirSync(dir).filter(name => name.endsWith('.tmp')).length === 0, JSON.stringify(readdirSync(dir)))
const reloaded = loadPersonas(dir, { log: quiet })
check('a new process reads the same mapping back', reloaded.personaFor('group:9')?.name === 'sns' && reloaded.getDefault() === 'base')
check('clearForChat drops one chat and persists it', reloaded.clearForChat('private:111') === true && reloaded.personaFor('private:111')?.name === 'base')
check('clearing twice reports false rather than rewriting the file', reloaded.clearForChat('private:111') === false)
const refused = throws(() => personas.setForChat('group:9', 'nope'))
check('an unknown persona is refused before anything is stored', refused instanceof Error && /has no file/.test(refused.message), refused?.message)
check('the refused mapping never reached disk', loadPersonas(dir, { log: quiet }).nameForChat('group:9') === 'sns')
check('a bad chat key is refused with usage', /chat key/.test(String(throws(() => personas.setForChat('  ', 'sns'))?.message)))
check('setting a default to a missing persona is refused', /has no file/.test(String(throws(() => personas.setDefault('nope'))?.message)))
check('and the default stayed where it was', personas.getDefault() === 'base')

console.log('\n6) compose() is the persona body plus the caller note, and nothing else')
const note = 'You may emit these directives inside your reply:\n- [reply] quote the message you are answering'
const composed = compose(base, { capabilityNote: note })
check('the persona body is untouched at the front', composed.startsWith(BASE_PROMPT), JSON.stringify(composed.slice(0, 60)))
check('the capability note is appended after one blank line', composed === `${BASE_PROMPT}\n\n${note}`, JSON.stringify(composed))
check('with no note the prompt is byte-identical to the file body', compose(base) === BASE_PROMPT)
const forbidden = ['DeepSeek Harness', 'Batching tool calls', 'Do not idle', 'system-reminder', 'subagent', 'tool_use', 'Working directory', 'harness']
for (const marker of forbidden) check(`no agent-framework marker: ${marker}`, !composed.toLowerCase().includes(marker.toLowerCase()), composed)
const store = loadPersonas(dir, { log: quiet })
check('the store exposes compose() for callers that only hold one object', store.compose(sns) === 'Keep group replies under 20 characters.')

console.log('\n7) a missing default persona degrades, it does not break the reply')
const warnBefore = warnLog.length
rmSync(path.join(dir, 'base.md'))
check('personaFor returns null instead of throwing', personas.personaFor('other:1') === null)
check('and warns with the file that is gone', warnLog.slice(warnBefore).some(line => line.includes('base.md') && line.includes('falls back')), JSON.stringify(warnLog.slice(warnBefore)))
const SYSTEM_PROMPT = 'You are chatting with a friend on QQ. Answer briefly in the language they used.'
check('the caller can fall back to config.systemPrompt', compose(personas.personaFor('other:1'), { fallback: SYSTEM_PROMPT }) === SYSTEM_PROMPT)
check('a chat with a working override is unaffected by the missing default', personas.personaFor('group:9')?.name === 'sns')
check('its fallback note still composes with the override', compose(personas.personaFor('group:9'), { fallback: SYSTEM_PROMPT }) === 'Keep group replies under 20 characters.')

console.log('\n8) a half-written overrides file cannot stop the bot')
writeFileSync(path.join(dir, 'overrides.json'), '{"version": 1, "default": "ba')
const warnBefore2 = warnLog.length
const recovered = loadPersonas(dir, { log: quiet })
check('the corrupt file is ignored, not fatal', recovered.getDefault() === '' && recovered.personaFor('group:9') === null)
check('the reason and the file are in the warning', warnLog.slice(warnBefore2).some(line => line.includes('overrides.json') && line.includes('not valid JSON')), JSON.stringify(warnLog.slice(warnBefore2)))
check('the unreadable copy is kept for inspection', readdirSync(dir).filter(name => name.startsWith('overrides.corrupt-')).length === 1, JSON.stringify(readdirSync(dir)))
check('a valid persona still resolves after the reset', recovered.resolve('sns').name === 'sns')

console.log(`\n${failures.length === 0 ? 'ALL CHECKS PASSED' : `${failures.length} CHECK(S) FAILED`}`)
for (const failure of failures) console.log(' - ' + failure)
rmSync(tmp, { recursive: true, force: true })
process.exit(failures.length === 0 ? 0 : 1)
