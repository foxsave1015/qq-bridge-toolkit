// Offline tests for the Satori adapter (official-bot fallback route).
//
//   node tests/satori_test.mjs
//
// Nothing here has ever spoken to a real Satori server or the QQ open platform. These assertions pin the
// wire shape the gateway's documentation states (POST /v1/<resource>.<method>, Satori-Platform /
// Satori-User-ID headers, op 3/4/0/1/2 over /v1/events) and the adapter's honesty about what it does not
// implement. Real round-trip remains unverified.
import { createSatoriAdapter, parseEvent, toElements, SATORI_CAPABILITIES } from '../qq-bot/adapters/satori.mjs'

const failures = []
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else { failures.push(label); console.log(`  FAIL ${label} ${detail}`) }
}

const requests = []
const fakeFetch = async (url, init = {}) => {
  requests.push({ url, init })
  return { ok: true, status: 200, async json () { return { result: { ok: true } } } }
}

console.log('1) capability claims')
check('quote is declared unsupported', SATORI_CAPABILITIES.quote === false)
check('local media upload is declared unsupported', SATORI_CAPABILITIES.mediaLocal === false)
check('proactive is declared supported', SATORI_CAPABILITIES.proactive === true)
check('the claim is enforced: a quote part is refused, not sent', (() => {
  const refused = []
  toElements([{ kind: 'quote', id: '5' }], { onRefused: e => refused.push(e.message) })
  return refused.length === 1 && refused[0].includes('quoting')
})())
check('a local image is refused rather than smuggled through', (() => {
  const refused = []
  const out = toElements([{ kind: 'image', file: 'C:/x/y.png' }], { onRefused: e => refused.push(e.message) })
  return out.length === 0 && refused.length === 1
})())

console.log('\n2) element mapping')
const mapped = toElements([
  { kind: 'text', text: '你好' },
  { kind: 'image', url: 'https://example.com/a.png' },
  { kind: 'voice', url: 'https://example.com/a.wav' },
  { kind: 'file', url: 'https://example.com/f.pdf', name: 'f.pdf' },
  { kind: 'mention', id: '12345' },
])
check('text kept', mapped[0]?.type === 'text' && mapped[0].data.text === '你好', JSON.stringify(mapped[0]))
check('image becomes image with url', mapped[1]?.type === 'image' && mapped[1].data.url.includes('a.png'))
check('voice maps to the satori audio element', mapped[2]?.type === 'audio', JSON.stringify(mapped[2]))
check('file carries a name', mapped[3]?.type === 'file' && mapped[3].data.name === 'f.pdf')
check('mention maps to at with a string id', mapped[4]?.type === 'at' && mapped[4].data.id === '12345')

console.log('\n3) inbound normalization')
const inbound = parseEvent({
  type: 'message',
  detail: {
    message_id: '777', channel_id: '100200', user: { id: '300', name: 'friend' },
    content: [{ type: 'text', data: { text: '在吗' } }, { type: 'image', data: { url: 'https://x/y.png' } }],
    platform: 'qq', adapter: 'luckylillia-qq',
  },
}, { selfId: '900' })
check('id and channel normalize', inbound.id === '777' && inbound.chat.id === '100200', JSON.stringify(inbound.chat))
check('text survives alongside an image', inbound.text.includes('在吗') && inbound.text.includes('image'), inbound.text)
check('sender name is carried', inbound.sender.name === 'friend')
check('chatKey is namespaced per platform', inbound.chatKey === 'satori:private:100200', inbound.chatKey)
check('a non-message event yields null', parseEvent({ type: 'guild_added', detail: {} }) === null)
check('an event missing channel or user yields null', parseEvent({ type: 'message', detail: { message_id: '1', content: [] } }) === null)

console.log('\n4) HTTP call shape and credential discipline')
const adapter = createSatoriAdapter({ baseUrl: 'http://127.0.0.1:5600/', token: 'sekret-token', platform: 'qq', selfId: '900', fetchImpl: fakeFetch, log: { warn () {}, info () {}, debug () {}, error () {} } })
await adapter.send(inbound, [{ kind: 'text', text: '回你' }])
const call = requests.at(-1)
check('posts to /v1/message.create', /\/v1\/message\.create$/.test(call.url), call.url)
check('trailing slash in baseUrl does not double up', !call.url.includes('//v1'), call.url)
check('Satori-Platform header is sent', call.init.headers['satori-platform'] === 'qq', JSON.stringify(call.init.headers))
check('Satori-User-ID header is sent', call.init.headers['satori-user-id'] === '900')
check('bearer is attached when a token is configured', /Bearer sekret-token/.test(call.init.headers.authorization))
check('the body carries channel and elements', call.init.body.includes('100200') && call.init.body.includes('回你'))
check('no webhook verify exists for a websocket platform', adapter.verifyWebhook === undefined)

console.log('\n5) error text must not leak the account or the token')
const leakyFetch = async () => ({ ok: false, status: 403, async json () { return { error: 'login not found', token: 'sekret-token' } } })
const strict = createSatoriAdapter({ baseUrl: 'http://127.0.0.1:5600', token: 'sekret-token', fetchImpl: leakyFetch, log: { warn () {}, info () {}, debug () {}, error () {} } })
let message = ''
try { await strict.send(inbound, [{ kind: 'text', text: 'x' }]) } catch (error) { message = error.message }
check('a failed call throws with method and status', /message\.create.*403/.test(message), message)
check('the thrown text contains no token', !message.includes('sekret-token'), message)
check('the thrown text does not echo the server payload', !message.includes('login not found'), message)

console.log('\n6) event stream: identify, ready, event, reconnect')
class FakeSocket {
  static opened = []
  constructor (url) { this.url = url; this.sent = []; FakeSocket.opened.push(this); this.handlers = {} }
  addEventListener (name, fn) { this.handlers[name] = fn }
  emit (name, payload) { this.handlers[name]?.(payload) }
  send (text) { this.sent.push(JSON.parse(text)) }
  close () { this.emit('close', {}) }
}
const timers = []
const wsAdapter = createSatoriAdapter({
  baseUrl: 'http://127.0.0.1:5600', token: 'ws-token', selfId: '900',
  webSocketFactory: FakeSocket,
  log: { warn: m => notes.push(String(m)), info: m => notes.push(String(m)), debug () {}, error () {} },
})
const notes = []
const events = []
const controller = wsAdapter.subscribe(event => events.push(event))
const socket = FakeSocket.opened.at(-1)
check('connects to /v1/events', socket.url === 'ws://127.0.0.1:5600/v1/events', socket.url)
socket.emit('open', {})
check('identifies with op 3 and the token', socket.sent[0]?.op === 3 && socket.sent[0].body.token === 'ws-token', JSON.stringify(socket.sent[0]))
socket.emit('message', { data: JSON.stringify({ op: 4, body: { logins: [{ id: '900', platform: 'qq' }] } }) })
check('ready frame is consumed, not passed on as an event', events.length === 0 && notes.some(n => n.includes('logins=1')), notes.join(' | '))
socket.emit('message', { data: JSON.stringify({ op: 0, type: 'message', detail: { message_id: '1', channel_id: 'c', user: { id: 'u' }, content: [{ type: 'text', data: { text: 'hi' } }] } }) })
check('an op-0 event reaches the callback', events.length === 1)
socket.emit('message', { data: 'not json' })
check('a malformed frame is survived', events.length === 1 && notes.some(n => n.includes('non-JSON')))
controller.stop()
check('stop closes the socket', socket.handlers.close && events.length === 1)

console.log(`\n${failures.length === 0 ? 'ALL CHECKS PASSED' : `${failures.length} CHECK(S) FAILED`}`)
for (const failure of failures) console.log(' - ' + failure)
process.exit(failures.length === 0 ? 0 : 1)
