// Does an Auth Token actually work? Ask the gateway's own signing service, without printing the secret.
//
//   node scripts/check-sign-token.mjs                      # reads the gateway's auth_token.txt
//   node scripts/check-sign-token.mjs --token-file <path>  # a file containing only the token
//   node scripts/check-sign-token.mjs --cdn china
//
// Why this exists: every personal-QQ route that still ships (LuckyLilliaBot ex-LLOneBot, Lagrange.Core)
// ends at the same bottleneck, a signing capability. Before spending an evening on installers and a QQ
// account, one HTTP call answers whether the credential works and which protocol profiles it permits.
// The token is never echoed; only its length and the service's verdict are shown.
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const GATEWAY_TOKEN = path.join(ROOT, 'vendor', 'llbot', 'bin', 'llbot', 'data', 'plugin-data', '@luckylillia-dev+plugin-nt-protocol', 'auth_token.txt')

function arg (name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const cdn = arg('cdn', 'cf')
// The endpoint the installed gateway itself uses (read from its shipped code, not remembered).
const baseUrl = arg('base-url', cdn === 'china' ? 'https://llbot-api-auth.wumiao.wang' : 'https://api-auth.luckylillia.com')
const tokenFile = arg('token-file', GATEWAY_TOKEN)

if (!existsSync(tokenFile)) {
  console.log(`no token file at: ${tokenFile}`)
  console.log('put the token in that file (the gateway reads it too), or pass --token-file <path>.')
  console.log('obtain one from the signing service page for your chosen line: cf / china.')
  process.exit(2)
}

const token = readFileSync(tokenFile, 'utf8').trim()
if (!token) {
  console.log(`token file exists but is empty: ${tokenFile}`)
  process.exit(2)
}

const url = `${baseUrl.replace(/\/+$/, '')}/api/sign/info`
console.log(`probing: ${url}`)
console.log(`token  : <${token.length} chars, from ${path.basename(tokenFile)}>`)

let response
try {
  response = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, signal: AbortSignal.timeout(30_000) })
} catch (error) {
  console.log(`request failed: ${error.message}`)
  console.log('the signing host may be unreachable from this network; try --cdn china, or run this where a browser works.')
  process.exit(1)
}

console.log(`http     : ${response.status}`)
const payload = await response.json().catch(() => null)

if (response.status === 401 || response.status === 403) {
  console.log('verdict  : REJECTED. The token is invalid, expired, or bound to a different line (cf vs china).')
  process.exit(1)
}
if (!payload || typeof payload !== 'object') {
  console.log('verdict  : unparseable response; the endpoint may have changed shape.')
  process.exit(1)
}

const quas = payload.permissions?.quas ?? payload.supported_quas ?? payload.quas ?? null
const fields = Object.keys(payload).slice(0, 12)
console.log(`fields   : ${fields.join(', ')}`)
if (Array.isArray(quas)) {
  console.log(`verdict  : ACCEPTED. ${quas.length} protocol profile(s) permitted:`)
  for (const q of quas.slice(0, 12)) console.log(`   ${q}`)
  console.log('\nnext: put this same file where the gateway reads it (path above), restart the gateway,')
  console.log('then log the account in at the WebUI. docs/qq-setup.md step 4.')
} else {
  console.log('verdict  : accepted, but the response carried no `quas` list, so the permitted profiles are')
  console.log('           unknown. Inspect the fields above before assuming login will succeed.')
}
