// Tests for scripts/gateway-dialect.mjs.
//
//   node tests/gateway_test.mjs
//
// Every fake gateway below answers with the app_name literal read out of a real distribution on this machine
// (see the header of scripts/gateway-dialect.mjs for the file and line), not from memory. That is the whole
// point of the suite: a fingerprint table built from recollection is how the vendor row for NapCat used to
// read "NapCat" when the gateway actually reports "NapCat.Onebot".
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const { analyse, classify, probe } = await import(pathToFileURL(path.join(HERE, '..', 'scripts', 'gateway-dialect.mjs')).href)

const results = []
const check = (label, condition, detail = '') => {
  results.push({ label, ok: Boolean(condition) })
  if (condition) console.log(`  ok   ${label}`)
  else console.log(`  FAIL ${label} ${detail}`)
}

// ---- the pure layer: the markers are what the vendors really send ---------------------------------------
check('LLOneBot is the LLBot marker (legacy name still in the bundle)', classify('LLOneBot') === 'llbot', classify('LLOneBot'))
check('LuckyLilliaBot also maps to llbot', classify('LuckyLilliaBot') === 'llbot')
check('NapCat.Onebot is the NapCat marker (not "NapCat")', classify('NapCat.Onebot') === 'napcat', classify('NapCat.Onebot'))
check('SnowLuma maps to snowluma', classify('SnowLuma') === 'snowluma')
check('SnowCat maps to snowluma', classify('SnowCat') === 'snowluma')
check('Lagrange.OneBot maps to lagrange', classify('Lagrange.OneBot') === 'lagrange')
check('an empty app_name is unknown, not guessed', classify('') === 'unknown')
check('a lookalike name is not matched as a vendor', classify('OneBotBot') === 'unknown', classify('OneBotBot'))

const shape = analyse({ retcode: 0, data: { online: false, good: false } }, { retcode: 0, data: { app_name: 'NapCat.Onebot', app_version: '4.7.4', protocol_version: 'v11' } })
check('analyse reports the vendor and version it saw', shape.vendor === 'napcat' && shape.app_version === '4.7.4', JSON.stringify(shape).slice(0, 160))
check('napcat is described as not signing events', shape.signsEvents === false)
check('the not-logged-in shape is reported as data', shape.notLoggedInShape === 'retcode 0, online false', shape.notLoggedInShape)
check('unknown vendors get an explicit warning, not a default', analyse({ retcode: 0, data: {} }, { retcode: 0, data: { app_name: 'MysteryBot' } }).advice.includes('unverified'))

// ---- the network layer: mock gateways, no login involved -----------------------------------------------
const GATEWAYS = {
  llbot: { app_name: 'LLOneBot', app_version: '9.0.13', protocol_version: 'v11' },
  napcat: { app_name: 'NapCat.Onebot', app_version: '4.7.4', protocol_version: 'v11' },
  snowluma: { app_name: 'SnowLuma', app_version: '2.1.1', protocol_version: 'v11' },
  broken: null,
}

const servers = []
function listen (server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}

for (const [name, info] of Object.entries(GATEWAYS)) {
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      if (name === 'broken') { res.writeHead(404, { 'content-type': 'text/html' }).end('<html>gateway behind a proxy</html>'); return }
      if (req.url === '/get_status') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', retcode: 0, data: { online: false, good: false } })); return }
      if (req.url === '/get_version_info') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', retcode: 0, data: info })); return }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ retcode: 1404, message: 'action not available' }))
    })
  })
  const port = await listen(server)
  servers.push(server)
  const out = await probe(`http://127.0.0.1:${port}`)
  check(`${name}: identified over the wire`, out.vendor === (name === 'broken' ? 'unknown' : name), `${out.vendor} / ${out.app_name}`)
  const expectedAuth = name === 'broken' ? 'not-a-gateway' : 'ok'
  check(`${name}: auth reported`, out.auth === expectedAuth, `${out.auth} vs ${expectedAuth}`)
  if (name === 'broken') check('a non-OneBot answer says check the port, not the network', /port|proxy/i.test(out.advice), out.advice)
}

// a gateway that demands a token and gets none: the answer must say so, not classify a stranger
const guarded = http.createServer((req, res) => {
  if (String(req.headers.authorization || '') !== 'Bearer right-token') { res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ retcode: 1008, message: 'bad token' })); return }
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', retcode: 0, data: { online: false, good: true } }))
})
servers.push(guarded)
const guardedPort = await listen(guarded)
const wrong = await probe(`http://127.0.0.1:${guardedPort}`, 'wrong')
check('a refused token is reported as refused, not misclassified', wrong.auth === 'rejected' && wrong.vendor === 'unknown', JSON.stringify(wrong).slice(0, 140))
check('and the advice names the flag to use', /--token/.test(wrong.advice), wrong.advice)
const right = await probe(`http://127.0.0.1:${guardedPort}`, 'right-token')
check('with the token the probe proceeds', right.auth === 'ok', right.auth)

// nothing listening at all
const missing = await probe('http://127.0.0.1:1')
check('an unreachable gateway exits with a usable sentence', missing.auth === 'unreachable' && /nothing answered/.test(missing.advice), JSON.stringify(missing).slice(0, 140))

for (const server of servers) server.close()

const failed = results.filter(r => !r.ok)
console.log(`\n${results.length} checks, ${failed.length} failed`)
if (failed.length) {
  console.log('failures:')
  for (const f of failed) console.log(' - ' + f.label)
}
process.exit(failed.length ? 1 : 0)
