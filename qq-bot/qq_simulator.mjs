// Local QQ stand-in for the OneBot bridge: no QQ account, no third-party client.
// It plays the part of NapCat/Lagrange — you type a "chat message", it posts a real OneBot 11
// event into whichever endpoint listens on the port you pass, and it prints whatever comes back
// through send_msg.
//
//   node qq-bot/qq_simulator.mjs <port> [group]
//
// <port> is wherever your bridge/relay listens (the relay defaults to 3200; a Harness plugin route
// uses its own session port). The bearer token is read with the same candidate list the relay
// uses, and never printed.
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { envFileCandidates } from './qq_relay.mjs'

const SIM_PORT = 3100
const harnessPort = Number(process.argv[2])
if (!Number.isInteger(harnessPort) || harnessPort < 1) {
  console.error('usage: node qq_simulator.mjs <port> [group]')
  process.exit(2)
}
const asGroup = process.argv.slice(3).length > 0

function readToken () {
  // Derived, never hard-coded: a committed file must not name a user or a drive.
  for (const file of envFileCandidates()) {
    let text
    try { text = readFileSync(file, 'utf8') } catch { continue }
    for (const line of text.split(/\r?\n/)) {
      const match = /^ONEBOT_TOKEN=(.*)$/.exec(line.trim())
      if (match?.[1]) return match[1]
    }
  }
  return null
}

const token = readToken()
if (!token) {
  console.error('ONEBOT_TOKEN was not found in the environment nor any candidate .env — the bridge would answer 503.')
  process.exit(2)
}
console.log('token read from .env (value not printed), length ' + token.length)

const sent = []
const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', chunk => chunks.push(chunk))
  req.on('end', () => {
    if (req.url !== '/send_msg') { res.writeHead(404).end('{}'); return }
    const auth = String(req.headers.authorization || '')
    if (auth !== 'Bearer ' + token) {
      res.writeHead(401).end('{"message":"the bridge sent a token that does not match"}')
      return
    }
    let body = null
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* ignore */ }
    if (body) {
      console.log('\n[bot -> chat] ' + String(body.message || '').replace(/\r?\n/g, '\n'))
      sent.push(body)
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"status":"ok","data":{"message_id":' + sent.length + '}}')
  })
})
await new Promise(resolve => server.listen(SIM_PORT, '127.0.0.1', resolve))
console.log('onebot stand-in listening on http://127.0.0.1:' + SIM_PORT)

const target = asGroup
  ? { message_type: 'group', group_id: 900001, user_id: 800001 }
  : { message_type: 'private', user_id: 800001 }
const label = asGroup ? 'group:900001' : 'private:800001'
console.log(`sender key: ${label}  (put this into the bridge row's allowFrom)`)
console.log('type a message, or /quit\n')

const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: 'you> ' })
rl.prompt()
rl.on('line', async line => {
  const text = line.trim()
  if (text === '/quit' || text === '/exit') { rl.close(); return }
  if (!text) { rl.prompt(); return }
  try {
    const response = await fetch(`http://127.0.0.1:${harnessPort}/onebot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ post_type: 'message', ...target, message_id: Date.now(), message: [{ type: 'text', text }] }),
    })
    if (response.status !== 200) {
      console.log(`the bridge answered ${response.status}: ${(await response.text()).slice(0, 200)}`)
      if (response.status === 503) console.log('  -> the Harness process has no ONEBOT_TOKEN: restart it after editing .env')
    }
  } catch (error) {
    console.log('could not reach the bridge: ' + error.message)
    console.log('  is the port right? check the URL in your browser bar.')
  }
  rl.prompt()
})
rl.on('close', () => { server.close(); console.log('\nsent ' + sent.length + ' reply/replies'); process.exit(0) })
