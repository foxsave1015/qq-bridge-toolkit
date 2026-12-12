// Point the gateway at the relay and give both the same shared token, without ever printing it.
//
//   node scripts/set-ob11-token.mjs            # apply
//   node scripts/set-ob11-token.mjs --show     # show what would be written, token masked
//
// It reads the token from $ONEBOT_TOKEN, else from $DSH_HOME/.env (default ~/.dsh/.env), and writes two
// onebot11 connections into LuckyLilliaBot's instance config: an HTTP server the relay calls, and an
// HTTP POST webhook that reports into the relay. The relay side is read from qq-bot/relay.config.json so
// the two cannot drift apart.
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGINS = path.join(ROOT, 'vendor', 'llbot', 'bin', 'llbot', 'data', 'instances', 'default', 'plugins.json')
const RELAY_CONFIG = path.join(ROOT, 'qq-bot', 'relay.config.json')
const ENV_FILE = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), '.env')

function token () {
  if (process.env.ONEBOT_TOKEN) return process.env.ONEBOT_TOKEN
  if (!existsSync(ENV_FILE)) throw new Error(`no ONEBOT_TOKEN in the environment and no ${ENV_FILE}`)
  for (const line of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const match = /^ONEBOT_TOKEN=(.*)$/.exec(line.trim())
    if (match?.[1]) return match[1]
  }
  throw new Error(`ONEBOT_TOKEN not present in ${ENV_FILE}`)
}

function relayEndpoint () {
  if (!existsSync(RELAY_CONFIG)) {
    console.warn(`warn: ${RELAY_CONFIG} missing; falling back to relay.config.example.json defaults`)
  }
  const file = existsSync(RELAY_CONFIG) ? RELAY_CONFIG : path.join(ROOT, 'qq-bot', 'relay.config.example.json')
  const config = JSON.parse(readFileSync(file, 'utf8'))
  const host = config.listenHost === '0.0.0.0' || config.listenHost === '::' ? '127.0.0.1' : config.listenHost
  return `http://${host}:${config.listenPort ?? 3200}${config.inboundPath ?? '/onebot'}`
}

const secret = token()
const postUrl = relayEndpoint()

if (!existsSync(PLUGINS)) {
  throw new Error(`${PLUGINS} not found. Install the gateway (scripts/install-llbot.ps1) and start LLBot once with the onebot11 plugin first.`)
}

const data = JSON.parse(readFileSync(PLUGINS, 'utf8'))
const entry = data.entries.find(e => e.name === '@luckylillia-dev/plugin-onebot11')
if (!entry) throw new Error('plugin-onebot11 is not in plugins.json; start LLBot with --plugin @luckylillia-dev/plugin-onebot11 once')

const httpUrl = new URL((JSON.parse(readFileSync(existsSync(RELAY_CONFIG) ? RELAY_CONFIG : path.join(ROOT, 'qq-bot', 'relay.config.example.json'), 'utf8')).onebotUrl) || 'http://127.0.0.1:3000')

entry.config ??= {}
const want = [
  // The gateway side the relay POSTs send_msg to. Bearer auth is accepted here.
  { type: 'http', enable: true, host: httpUrl.hostname, port: Number(httpUrl.port) || 3000, token: secret, messageFormat: 'array' },
  // The gateway -> relay direction. Signed with X-Signature, no Authorization header.
  { type: 'http-post', enable: true, url: postUrl, token: secret, messageFormat: 'array' },
]

if (process.argv.includes('--show')) {
  const masked = want.map(c => ({ ...c, token: `<${c.token.length} chars>` }))
  console.log(JSON.stringify(masked, null, 2))
} else {
  entry.config.connect ??= []
  for (const w of want) {
    const existing = entry.config.connect.find(c => c.type === w.type)
    if (existing) Object.assign(existing, w)
    else entry.config.connect.push({ ...w })
  }
  writeFileSync(PLUGINS, JSON.stringify(data, null, 2), 'utf8')
  console.log(`ok: token (${secret.length} chars, value never printed) written into ${want.length} onebot11 connections`)
  console.log(`    http      -> ${httpUrl.host}                 (relay calls send_msg here)`)
  console.log(`    http-post -> ${postUrl}        (gateway reports events here)`)
  console.log('restart LLBot for the change to load.')
}
