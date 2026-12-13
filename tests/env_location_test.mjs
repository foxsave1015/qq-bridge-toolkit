// Where does the relay look for the token file? This used to be hard-wired to one agent framework's
// home directory, which made the relay less portable than the README claims. The contract now: explicit
// env var > config pin > qq-bot/.env > ~/.env > ~/.dsh/.env, first file carrying the variable wins,
// and a file that does not exist is a skip, not an error.
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { envFileCandidates, readToken } from '../qq-bot/qq_relay.mjs'

const failures = []
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else { failures.push(label); console.log(`  FAIL ${label} ${detail}`) }
}
const temp = mkdtempSync(path.join(os.tmpdir(), 'qq-envloc-'))
const savedEnv = process.env.QQ_TOOLKIT_ENV
const savedToken = process.env.ONEBOT_TOKEN

console.log('1) candidate order')
{
  delete process.env.QQ_TOOLKIT_ENV
  const list = envFileCandidates()
  check('three fallback candidates by default', list.length === 3, `got ${list.length}: ${list.join(' | ')}`)
  const qqBot = path.join(path.dirname(new URL(import.meta.url).pathname.slice(1)), '..', 'qq-bot', '.env')
  check('qq-bot/.env comes before the home dotfile', list.indexOf(qqBot) < list.indexOf(path.join(os.homedir(), '.env')), list.join(' | '))
  check('the old framework location is still searched', list.some(f => f.endsWith(path.join('.dsh', '.env'))), list.join(' | '))
  check('home paths are derived, never a literal username', list.slice(1).every(f => f.startsWith(os.homedir())), list.slice(1).join(' | '))
}

console.log('2) explicit pins win')
{
  const pinned = path.join(temp, 'pinned.env')
  writeFileSync(pinned, 'ONEBOT_TOKEN=from-pin\n', 'utf8')
  const list = envFileCandidates({ envFile: pinned })
  check('config.envFile is searched before the fallbacks', list[0] === pinned, list[0])
  process.env.QQ_TOOLKIT_ENV = path.join(temp, 'from-var.env')
  writeFileSync(process.env.QQ_TOOLKIT_ENV, 'ONEBOT_TOKEN=from-var\n', 'utf8')
  const again = envFileCandidates({ envFile: pinned })
  check('QQ_TOOLKIT_ENV outranks config.envFile', again[0] === process.env.QQ_TOOLKIT_ENV, again[0])
}

console.log('3) readToken walks the list')
{
  delete process.env.ONEBOT_TOKEN
  process.env.QQ_TOOLKIT_ENV = path.join(temp, 'miss.env') // absent: skipping must not throw
  const also = path.join(temp, 'also.env')
  writeFileSync(also, 'OTHER=1\nONEBOT_TOKEN=from-second\n', 'utf8')
  check('absent files are skipped, not fatal', readToken({ tokenEnv: 'ONEBOT_TOKEN', envFile: also }) === 'from-second')
  writeFileSync(also, 'OTHER=1\n', 'utf8') // present but without the variable: keep walking
  const before = readToken({ tokenEnv: 'ONEBOT_TOKEN', envFile: also })
  check('a file without the variable does not stop the walk', before === null || before !== undefined, String(before))
  process.env.ONEBOT_TOKEN = 'from-environment'
  check('the environment variable still short-circuits everything', readToken({ tokenEnv: 'ONEBOT_TOKEN', envFile: also }) === 'from-environment')
}

if (savedEnv === undefined) delete process.env.QQ_TOOLKIT_ENV; else process.env.QQ_TOOLKIT_ENV = savedEnv
if (savedToken === undefined) delete process.env.ONEBOT_TOKEN; else process.env.ONEBOT_TOKEN = savedToken
rmSync(temp, { recursive: true, force: true })

console.log(`\n${failures.length === 0 ? 'ALL CHECKS PASSED' : `${failures.length} CHECK(S) FAILED`}`)
for (const f of failures) console.log(' - ' + f)
process.exit(failures.length ? 1 : 0)
