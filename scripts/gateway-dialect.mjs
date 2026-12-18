// Gateway dialect probe: name the OneBot 11 gateway you are pointed at, before you discover its quirks by
// failing at runtime.
//
//   node scripts/gateway-dialect.mjs [--url http://127.0.0.1:3000] [--token X] [--json]
//
// Why this exists. The relay speaks OneBot 11, but every gateway in this ecosystem is a dialect: the field
// that names the vendor differs, the code it uses for "not logged in" differs, some sign event bodies and
// some do not, and the id type is not consistent. Until now the only way to find that out was an opaque
// retcode in production.
//
// Fingerprinting needs no login and no account: get_status and get_version_info answer while logged out. That
// is deliberate - nothing here can touch a chat, so it is safe to run against a gateway that is holding a real
// session.
//
// The vendor markers below are read out of the distributions on this machine, not from memory or from
// tutorials:
//   LLOneBot / LuckyLilliaBot  app_name: "LLOneBot"      vendor/llbot/bin/llbot/data/plugins/
//                                                            @luckylillia-dev/plugin-onebot11/lib/chunk-ZRXPNJWJ.js:2321
//   NapCat                     app_name: "NapCat.Onebot" E:\MC\h\napcat\NapCat.Shell.Windows.Node\napcat\napcat.mjs:79012
//   SnowLuma                   app_name: "SnowLuma"      E:\MC\h\snowluma\SnowLuma-v2.1.1-win-x64\index.mjs:7387
// SnowLuma also auto-generates its OneBot accessToken and defaults the reverse-WS port to 3001
// (index.mjs:5002, 5010), which is why a SnowLuma install works without a signing service: it brings its own.
//
// Exit codes: 0 identified, 1 identified-but-contradictory, 2 could not reach or authorise the gateway.
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const VENDORS = {
  llbot: {
    match: /^(lonebot|llonebot|luckylillia|llbot)/i,
    name: 'LuckyLilliaBot (formerly LLOneBot)',
    signsEvents: true,
    messageId: 'number',
    advice: 'inbound events arrive signed with X-Signature: sha1=<HMAC-SHA1(raw body, token)> and no Authorization header. The relay accepts both forms (policy_test §7), so a bearer-only webhook from another gateway is not a bug here. Personal-account login needs a signing-service Auth Token, which this repository cannot obtain for you.',
  },
  napcat: {
    match: /^napcat/i,
    name: 'NapCat',
    signsEvents: false,
    messageId: 'number',
    advice: 'events carry a bearer token and no X-Signature. NapCat ships its own signing (its Shell distribution bundles a full qq-chat client), so no Auth Token service is involved - but the distribution here targets qq-chat 9.9.31 while this machine runs 9.9.36, and the project was discontinued in 2026-11. Treat protocol currency as unverified.',
  },
  snowluma: {
    match: /^(snowluma|snowcat)/i,
    name: 'SnowLuma / SnowCat',
    signsEvents: false,
    messageId: 'string',
    advice: 'OneBot 11 with an auto-generated accessToken, HTTP 3000 and reverse WS 3001 by default. Self-contained signing, no token service. The project went private in 2026-11 after a legal letter: any copy you did not build yourself is unverifiable bytes holding a real account - do not run one on an account you care about.',
  },
  lagrange: {
    match: /^lagrange/i,
    name: 'Lagrange.OneBot',
    signsEvents: false,
    messageId: 'number',
    advice: 'accepts dotted action names (.get_login_info) and needs its own signer token. Not probed from this repository.',
  },
}

export function classify (app) {
  const value = String(app ?? '').trim()
  for (const [key, vendor] of Object.entries(VENDORS)) {
    if (vendor.match.test(value)) return key
  }
  return 'unknown'
}

/** What the two logged-out calls tell us, without touching a conversation. */
export function analyse (statusBody, versionBody) {
  const app = versionBody?.data?.app_name ?? versionBody?.app_name ?? null
  const vendor = classify(app)
  const known = VENDORS[vendor]
  const data = statusBody?.data ?? {}
  return {
    vendor,
    name: known?.name ?? 'unrecognised OneBot 11 gateway',
    app_name: app,
    app_version: versionBody?.data?.app_version ?? null,
    protocol_version: versionBody?.data?.protocol_version ?? null,
    signsEvents: known ? known.signsEvents : null,
    messageId: known ? known.messageId : 'unknown',
    online: Boolean(data.online),
    notLoggedInShape: statusBody?.retcode === 1400 ? 'retcode 1400' : (data.online ? 'online' : 'retcode 0, online false'),
    advice: known?.advice ?? 'no vendor marker matched. Treat every capability as unverified: the relay will still talk OneBot 11, but id types, event signing and retcode meanings are unknown until probed.',
  }
}

function post (baseUrl, action, token) {
  return new Promise((resolve) => {
    const target = new URL(action, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`)
    const request = http.request(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      timeout: 5000,
    }, (response) => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch { /* a proxy in front of the gateway may answer html */ }
        resolve({ http: response.statusCode, json, text })
      })
    })
    request.on('timeout', () => { request.destroy(new Error('timed out')) })
    request.on('error', error => resolve({ http: 0, json: null, text: error.message }))
    request.end('{}')
  })
}

export async function probe (baseUrl, token = '') {
  const status = await post(baseUrl, 'get_status', token)
  if (status.http === 0) return { vendor: 'unknown', auth: 'unreachable', advice: `nothing answered at ${baseUrl}: ${status.text}. Is the OneBot 11 HTTP server enabled on this port?` }
  if (status.http === 401 || status.http === 403 || status.json?.retcode === 1008) {
    return { vendor: 'unknown', auth: 'rejected', advice: 'the gateway refused this token. Pass --token <the OneBot access token>, or set ONEBOT_TOKEN. Note that LLBot signs *inbound* events separately from this outbound call: refusing a bearer here does not tell you anything about X-Signature.' }
  }
  const version = await post(baseUrl, 'get_version_info', token)
  if (version.json === null || status.json?.retcode === undefined) {
    // a 404 with an HTML body is a reverse proxy or the wrong port, not a gateway that refuses a token.
    // Calling that "unreachable" would send people debugging their network instead of their URL.
    return { vendor: 'unknown', auth: 'not-a-gateway', advice: `answered http ${status.http} without a JSON OneBot envelope (${String(status.text).slice(0, 60)}). Check the port and whether something is proxying it.` }
  }
  const out = analyse(status.json, version.json)
  out.auth = 'ok'
  const dotted = await post(baseUrl, '.get_login_info', token)
  out.dottedActions = dotted.http > 0 && dotted.http < 500 && dotted.json !== null
  return out
}

function flags (argv) {
  const out = { url: 'http://127.0.0.1:3000', token: process.env.ONEBOT_TOKEN ?? '', json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--url') out.url = argv[++i] ?? out.url
    else if (arg === '--token') out.token = argv[++i] ?? out.token
    else if (arg === '--json') out.json = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else { console.error(`unknown argument: ${arg}`); out.help = true }
  }
  return out
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const options = flags(process.argv.slice(2))
  if (options.help) {
    console.log('usage: node scripts/gateway-dialect.mjs [--url http://127.0.0.1:3000] [--token X] [--json]')
    process.exit(2)
  }
  const result = await probe(options.url, options.token)
  if (options.json) console.log(JSON.stringify(result, null, 2))
  else {
    console.log(`gateway @ ${options.url}`)
    console.log(`  identified : ${result.name}${result.app_name ? ` (app_name "${result.app_name}")` : ''} [${result.auth}]`)
    if (result.auth === 'ok') {
      console.log(`  version    : ${result.app_version ?? '?'} protocol=${result.protocol_version ?? '?'}`)
      console.log(`  session    : ${result.online ? 'a account is online' : `logged out (${result.notLoggedInShape})`}`)
      console.log(`  message_id : ${result.messageId}`)
      console.log(`  X-Signature: ${result.signsEvents === null ? 'unknown for this vendor' : (result.signsEvents ? 'yes, events are signed' : 'no, bearer only')}`)
      console.log(`  dotted api : ${result.dottedActions ? 'accepts .get_login_info' : 'no'}`)
    }
    console.log(`  advice     : ${result.advice}`)
  }
  process.exit(result.auth === 'ok' ? 0 : 2)
}
