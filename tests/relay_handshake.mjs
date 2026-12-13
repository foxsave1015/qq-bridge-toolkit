// One real-signed webhook into the relay, built byte-for-byte the way plugin-onebot11 does it
// (see data/plugins/@luckylillia-dev/plugin-onebot11/lib/index.js:9010-9020). Proves the shared token
// and the X-Signature path agree between what LLBot will send and what the relay accepts.
//
//   node tests/relay_handshake.mjs
//
// Expected: 200 from the relay, a model reply generated, then a send_msg failure to 127.0.0.1:3000
// because no QQ account is logged in yet - that failure is the correct end state today.
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { envFileCandidates } from '../qq-bot/qq_relay.mjs'

function token () {
  if (process.env.ONEBOT_TOKEN) return process.env.ONEBOT_TOKEN
  for (const file of envFileCandidates()) {
    let text
    try { text = readFileSync(file, 'utf8') } catch { continue }
    for (const line of text.split(/\r?\n/)) {
      const match = /^ONEBOT_TOKEN=(.*)$/.exec(line.trim())
      if (match?.[1]) return match[1]
    }
  }
  throw new Error('ONEBOT_TOKEN unavailable (set it in the environment or in one of: ' + envFileCandidates().join(', ') + ')')
}

const secret = token()
const event = {
  time: Math.floor(Date.now() / 1000),
  self_id: 800000,
  post_type: 'message',
  message_type: 'private',
  user_id: 800001,
  group_id: 0,
  message_id: 4242,
  message: [{ type: 'text', data: { text: '测试一下签名通路' } }],
  original_message: [],
  sender: { user_id: 800001, nickname: 'tester', card: '', sex: 'unknown', age: 0, level: '1', role: 'member' },
}
// plugin-onebot11 puts text in `data.text`; the relay's textOf() must cope with that shape.
const body = JSON.stringify(event)
const signature = `sha1=${createHmac('sha1', secret).update(body).digest('hex')}`

const response = await fetch('http://127.0.0.1:3200/onebot', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-self-id': '800000', 'x-signature': signature },
  body,
})
console.log(`http status = ${response.status}`)
console.log(`body        = ${await response.text()}`)
console.log(`token used  = <${secret.length} chars, not printed>`)
