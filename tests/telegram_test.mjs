// Offline unit tests for the Telegram adapter: an injected fake fetch, no account, no network. The point
// is to prove the bus contract holds on a second platform - normalized inbound, capability-honest
// outbound, and credentials that never reach a log line.
//
//   node tests/telegram_test.mjs
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assertAdapter, fitToCapabilities, CAPABILITIES, PART_KINDS } from '../qq-bot/core/bus.mjs'
import { createTelegramAdapter, parseUpdate, toPlainText, verifyWebhook, TELEGRAM_CAPABILITIES } from '../qq-bot/adapters/telegram.mjs'
import { createScheduler } from '../qq-bot/core/schedule.mjs'

const BOT_TOKEN = '1234567:AA-offline-fake-token-000000'
const WEBHOOK_SECRET = 'offline-webhook-secret-9d2c'
process.env.TELEGRAM_TEST_BOT_TOKEN = BOT_TOKEN
process.env.TELEGRAM_TEST_WEBHOOK_SECRET = WEBHOOK_SECRET

const failures = []
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else { failures.push(label); console.log(`  FAIL ${label} ${detail}`) }
}

// Every credential-bearing string this suite ever produces, collected so the last section can audit it.
const seenLogs = []
const seenErrors = []

function loggerOf (label) {
  const lines = []
  const push = level => message => { lines.push(`${level} ${message}`); seenLogs.push(`${label} ${level} ${message}`) }
  return { lines, info: push('info'), warn: push('warn'), error: push('error'), debug: push('debug') }
}

/**
 * Fake Bot API: records every request (url, method, headers, body, parsed JSON fields) and answers with a
 * script keyed by method. Anything not scripted answers ok with a fresh message id.
 */
const allUrls = []

function harness ({ respond = () => undefined } = {}) {
  const calls = []
  const fetchImpl = async (url, init) => {
    const method = String(url).split('/').pop()
    const entry = { url: String(url), method, headers: init?.headers ?? {}, body: init?.body }
    allUrls.push(entry.url)
    if (typeof entry.body === 'string') entry.fields = JSON.parse(entry.body)
    calls.push(entry)
    const payload = respond(method, entry) ?? { ok: true, result: { message_id: 9000 + calls.length, date: 1700000000 } }
    return { ok: payload.ok !== false, status: payload.status ?? (payload.ok === false ? 400 : 200), json: async () => payload }
  }
  return { calls, fetchImpl }
}

const methodsOf = calls => calls.map(call => call.method)
const bodyOf = call => call.fields ?? Object.fromEntries([...(call.body ?? new FormData())].map(([key, value]) => [key, value]))

const tmp = mkdtempSync(path.join(os.tmpdir(), 'telegram-adapter-'))
const media = path.join(tmp, 'media')
mkdirSync(media, { recursive: true })
const photoFile = path.join(media, 'photo.jpg')
const wavFile = path.join(media, 'say.wav')
const oggFile = path.join(media, 'say.ogg')
const pdfFile = path.join(media, 'report.pdf')
writeFileSync(photoFile, Buffer.alloc(1200, 0x5a))
writeFileSync(wavFile, Buffer.from('RIFFfakewav'))
writeFileSync(oggFile, Buffer.from('OggSfakethe'))
writeFileSync(pdfFile, Buffer.from('%PDF-1.4 fake'))

function adapterOf ({ respond, capabilities, label = 'adapter', ...options } = {}) {
  const h = harness({ respond })
  const logger = loggerOf(options.label ?? 'adapter')
  const adapter = createTelegramAdapter({
    botTokenEnv: 'TELEGRAM_TEST_BOT_TOKEN',
    webhookSecretEnv: 'TELEGRAM_TEST_WEBHOOK_SECRET',
    fetchImpl: h.fetchImpl,
    log: logger,
    ...options,
  })
  if (capabilities) adapter.capabilities = { ...TELEGRAM_CAPABILITIES, ...capabilities }
  return { ...h, logger, adapter }
}

const catchOf = async fn => {
  try { await fn(); return null } catch (error) { seenErrors.push(error.message); return error }
}

// ---- fixtures ---------------------------------------------------------------------------------------
const privateText = {
  update_id: 11,
  message: {
    message_id: 42,
    from: { id: 555, is_bot: false, first_name: 'Ada', last_name: 'Lovelace', username: 'ada' },
    chat: { id: 555, type: 'private', first_name: 'Ada' },
    date: 1700000000,
    text: 'hello there',
  },
}
const groupText = {
  update_id: 12,
  message: {
    message_id: 43,
    from: { id: 777, first_name: 'Ben', username: 'ben' },
    chat: { id: -1001234567890, type: 'supergroup', title: 'dev room' },
    date: 1700000001,
    text: '@echo_bot hi',
    entities: [{ type: 'mention', offset: 0, length: 9 }],
  },
}
const photoUpdate = {
  update_id: 13,
  message: {
    message_id: 44,
    from: { id: 777, first_name: 'Ben' },
    chat: { id: -1, type: 'group', title: 'room' },
    date: 1700000002,
    photo: [{ file_id: 'small', file_unique_id: 'u1', width: 90, height: 60 }, { file_id: 'big', file_unique_id: 'u2', width: 1280, height: 720 }],
    caption: 'look at this',
  },
}

console.log('1) bus contract')
const shape = adapterOf({})
const adapter = shape.adapter
check('assertAdapter accepts it', assertAdapter(adapter) === adapter)
check('name is telegram', adapter.name === 'telegram')
check('parse/send/verifyWebhook are functions', typeof adapter.parse === 'function' && typeof adapter.send === 'function' && typeof adapter.verifyWebhook === 'function')
check('both inbound channels exist', typeof adapter.poll === 'function' && typeof adapter.parse === 'function')
check('capabilities declare exactly the contract keys', Object.keys(adapter.capabilities).sort().join(',') === Object.keys(CAPABILITIES).sort().join(','), Object.keys(adapter.capabilities).join(','))
check('every capability is a boolean', Object.values(adapter.capabilities).every(value => typeof value === 'boolean'))
check('unknown capabilities are not invented', Object.keys(adapter.capabilities).every(key => key in CAPABILITIES))

console.log('\n2) webhook secret verification (fail-closed)')
const goodHeaders = { 'x-telegram-bot-api-secret-token': WEBHOOK_SECRET }
check('matching secret accepted', adapter.verifyWebhook(JSON.stringify(privateText), goodHeaders) === true)
check('mismatched secret rejected', adapter.verifyWebhook(JSON.stringify(privateText), { 'x-telegram-bot-api-secret-token': 'wrong-wrong' }) === false)
check('missing header rejected', adapter.verifyWebhook(JSON.stringify(privateText), {}) === false)
check('header name case does not matter', adapter.verifyWebhook('', { 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET }) === true)
const headerClass = { get: name => (name === 'x-telegram-bot-api-secret-token' ? WEBHOOK_SECRET : null) }
check('a Headers object works', adapter.verifyWebhook('', headerClass) === true)
const noSecret = adapterOf({ webhookSecretEnv: 'TELEGRAM_TEST_UNSET' })
check('no secret configured rejects everything (fail-closed)', noSecret.adapter.verifyWebhook('', goodHeaders) === false)
check('empty secret never matches an empty header', verifyWebhook('', { 'x-telegram-bot-api-secret-token': '' }, '') === false)
check('different lengths rejected without timing leak shape', verifyWebhook('', { 'x-telegram-bot-api-secret-token': 'short' }, WEBHOOK_SECRET) === false)

console.log('\n3) inbound normalization')
const inbound = adapter.parse(privateText)
check('private chat kind comes from chat.type', inbound.chat.kind === 'private', inbound.chat.kind)
check('chat.id is a string', inbound.chat.id === '555' && typeof inbound.chat.id === 'string')
check('sender.id from from.id', inbound.sender.id === '555')
check('sender.name is the display name', inbound.sender.name === 'Ada Lovelace', inbound.sender.name)
check('platform is telegram', inbound.platform === 'telegram')
check('id is the raw message id (the quote path needs it)', inbound.id === '42')
check('text preserved', inbound.text === 'hello there')
check('segments keep the text part', inbound.segments[0]?.type === 'text' && inbound.segments[0]?.data.text === 'hello there')
check('poke is false, Telegram has no nudge', inbound.poke === false)
check('private chat counts as addressed', inbound.atMe === true)
check('replyTo null without reply_to_message', inbound.replyTo === null)
check('raw update kept', inbound.raw === privateText)
check('chatKey is platform-namespaced', inbound.chatKey === 'telegram:private:555', inbound.chatKey)
check('senderKey is platform-namespaced', inbound.senderKey === 'telegram:private:555', inbound.senderKey)

const group = adapter.parse(groupText, { selfUsername: 'echo_bot' })
check('supergroup maps to group', group.chat.kind === 'group', group.chat.kind)
check('negative chat id preserved', group.chat.id === '-1001234567890')
check('mention of this bot sets atMe', group.atMe === true)
check('sender falls back to first name', group.sender.name === 'Ben')
const groupUnknown = adapter.parse(groupText)
check('an unverifiable mention does not wake (fail-closed)', groupUnknown.atMe === false)
check('bare /start in a group is not addressing', adapter.parse({
  update_id: 1, message: { message_id: 5, from: { id: 1 }, chat: { id: -2, type: 'group' }, text: '/start', entities: [{ type: 'bot_command', offset: 0, length: 6 }] },
}, { selfUsername: 'echo_bot' }).atMe === false)
check('/start@thisbot is addressing', adapter.parse({
  update_id: 1, message: { message_id: 5, from: { id: 1 }, chat: { id: -2, type: 'group' }, text: '/start@echo_bot', entities: [{ type: 'bot_command', offset: 0, length: 15 }] },
}, { selfUsername: 'echo_bot' }).atMe === true)
check('mention of a different user is not addressing', adapter.parse({
  update_id: 1, message: { message_id: 5, from: { id: 1 }, chat: { id: -2, type: 'group' }, text: '@someone_else hi', entities: [{ type: 'mention', offset: 0, length: 13 }] },
}, { selfUsername: 'echo_bot' }).atMe === false)
check('text_mention matched by bot id', adapter.parse({
  update_id: 1, message: { message_id: 5, from: { id: 1 }, chat: { id: -2, type: 'group' }, text: 'hi', entities: [{ type: 'text_mention', user: { id: 999 } }] },
}, { selfId: '999' }).atMe === true)

const photo = adapter.parse(photoUpdate)
check('photo becomes a description, not a dropped turn', /photo/.test(photo.text) && /does not read image content/.test(photo.text), photo.text)
check('caption kept alongside the description', photo.text.includes('look at this'), photo.text)
check('largest variant is the file_id kept for a download hook', photo.segments.some(s => s.type === 'photo' && s.data.file_id === 'big' && s.data.variants === 2), JSON.stringify(photo.segments))
check('voice described and duration surfaced', adapter.parse({
  update_id: 2, message: { message_id: 6, from: { id: 3 }, chat: { id: 3, type: 'private' }, voice: { file_id: 'VF', duration: 12, mime_type: 'audio/ogg' } },
}).text.includes('voice message (12s)'), adapter.parse({ update_id: 2, message: { message_id: 6, from: { id: 3 }, chat: { id: 3, type: 'private' }, voice: { file_id: 'VF', duration: 12 } } }).text)
check('voice is not transcribed, and says so', /does not transcribe/.test(adapter.parse({
  update_id: 2, message: { message_id: 6, from: { id: 3 }, chat: { id: 3, type: 'private' }, voice: { file_id: 'VF' } },
}).text))
check('audio named', adapter.parse({
  update_id: 3, message: { message_id: 7, from: { id: 3 }, chat: { id: 3, type: 'private' }, audio: { file_id: 'AF', file_name: 'song.mp3' } },
}).text.includes('song.mp3'))
check('document named', adapter.parse({
  update_id: 4, message: { message_id: 8, from: { id: 3 }, chat: { id: 3, type: 'private' }, document: { file_id: 'DF', file_name: 'report.pdf', file_size: 1234 } },
}).text.includes('report.pdf'))
const quoted = adapter.parse({
  update_id: 5,
  message: { message_id: 45, from: { id: 777 }, chat: { id: -1, type: 'group' }, text: 'answering you', reply_to_message: { message_id: 42, from: { id: 555 }, chat: { id: -1, type: 'group' }, text: 'hello there' } },
})
check('reply_to_message becomes replyTo.id', quoted.replyTo?.id === '42', JSON.stringify(quoted.replyTo))
check('reply_to_message text carried', quoted.replyTo?.text === 'hello there')
check('a quoted photo is described too', adapter.parse({
  update_id: 6, message: { message_id: 46, from: { id: 1 }, chat: { id: -1, type: 'group' }, text: 'x', reply_to_message: { message_id: 44, chat: { id: -1, type: 'group' }, photo: [{ file_id: 'p', width: 10, height: 10 }] } },
}).replyTo.text.includes('photo'))

const anonymous = adapter.parse({
  update_id: 90, message: { message_id: 91, chat: { id: -5, type: 'supergroup', title: 'room' }, sender_chat: { id: -6, title: 'News channel' }, text: 'posted by the channel' },
})
check('a message with no from keeps an empty sender id', anonymous.sender.id === '')
check('and falls back to sender_chat for a display name', anonymous.sender.name === 'News channel', anonymous.sender.name)
check('an empty message yields empty text, not a crash', adapter.parse({ update_id: 92, message: { message_id: 93, from: { id: 8 }, chat: { id: 8, type: 'private' } } }).text === '')

for (const [label, update] of Object.entries({
  callback_query: { update_id: 7, callback_query: { id: 'c', message: { message_id: 1 }, data: 'x' } },
  inline_query: { update_id: 8, inline_query: { id: 'i', query: 'x' } },
  poll_answer: { update_id: 9, poll_answer: { poll_id: 'p' } },
  my_chat_member: { update_id: 10, my_chat_member: { chat: { id: -1, type: 'group' } } },
  edited_message: { update_id: 14, edited_message: { message_id: 42, chat: { id: 1, type: 'private' }, text: 'changed' } },
  channel_post: { update_id: 15, channel_post: { message_id: 1, chat: { id: -100, type: 'channel' }, text: 'broadcast' } },
  join_request: { update_id: 16, chat_join_request: { chat: { id: -1, type: 'group' } } },
  member_joined: { update_id: 17, message: { message_id: 20, chat: { id: -1, type: 'group' }, from: { id: 5 }, new_chat_members: [{ id: 9 }] } },
  future_type: { update_id: 18, some_update_nobody_built_yet: { message_id: 1 } },
})) check(`${label} returns null`, adapter.parse(update) === null)
check('null / non-object returns null', adapter.parse(null) === null && adapter.parse('x') === null && parseUpdate() === null)
check('a channel chat is not a conversation', adapter.parse({ update_id: 19, message: { message_id: 1, chat: { id: -100, type: 'channel' }, text: 'hi' } }) === null)

console.log('\n4) markdown and HTML degrade to plain text')
const stripped = toPlainText('# Title\n**bold** and *italic* and ~~strike~~\n`code` and [label](https://example.com/x)\n<b>html</b> <a href="https://e.com">link</a> &amp; &lt;tag&gt;')
check('heading marker removed', stripped.includes('Title') && !stripped.includes('# Title'), stripped)
check('bold and italic markers removed', stripped.includes('bold and') && stripped.includes('italic') && !/\*/.test(stripped), stripped)
check('strike removed', stripped.includes('strike') && !stripped.includes('~~'))
check('inline code markers removed, content kept', stripped.includes('code') && !stripped.includes('`code`'), stripped)
check('link becomes label (url)', stripped.includes('label (https://example.com/x)'), stripped)
check('html tags dropped, content kept', stripped.includes('html') && stripped.includes('link') && !/<[ab]/.test(stripped), stripped)
check('entities decoded', stripped.includes('& <tag>'), stripped)
check('fenced code block markers dropped, body kept', toPlainText('```js\nconst a = 1\n```').includes('const a = 1') && !toPlainText('```js\nconst a = 1\n```').includes('```'))
check('snake_case untouched', toPlainText('user_name and __proto__') === 'user_name and __proto__', toPlainText('user_name and __proto__'))
check('multiplication untouched', toPlainText('2 * 3 * 4') === '2 * 3 * 4', toPlainText('2 * 3 * 4'))
check('crlf normalized to lf', toPlainText('a\r\nb') === 'a\nb', JSON.stringify(toPlainText('a\r\nb')))
check('empty in, empty out', toPlainText('') === '' && toPlainText(null) === '')

console.log('\n5) outbound mapping')
const textSend = adapterOf({ selfUsername: 'echo_bot' })
const replyInbound = textSend.adapter.parse(privateText)
await textSend.adapter.send(replyInbound, [{ kind: 'text', text: '**hi** there' }])
check('text becomes sendMessage', methodsOf(textSend.calls).join(',') === 'sendMessage', methodsOf(textSend.calls).join(','))
check('chat_id is the inbound chat', bodyOf(textSend.calls[0]).chat_id === '555', JSON.stringify(bodyOf(textSend.calls[0])))
check('markup degraded in the request', bodyOf(textSend.calls[0]).text === 'hi there', JSON.stringify(bodyOf(textSend.calls[0]).text))
check('no parse_mode is ever sent', textSend.calls.every(call => bodyOf(call).parse_mode === undefined))
const sentBack = await textSend.adapter.send(replyInbound, [{ kind: 'text', text: 'x' }])
check('send returns one entry per sent message, for a later edit', Array.isArray(sentBack) && sentBack.length === 1 && typeof sentBack[0]?.message_id === 'number', JSON.stringify(sentBack))

const longSend = adapterOf({})
const long = `${'word '.repeat(1500)}tail`
await longSend.adapter.send({ chat: { id: '555' } }, [{ kind: 'text', text: long }])
check('an over-long reply splits into several messages', longSend.calls.length === 2, `${longSend.calls.length} calls`)
check('every chunk fits the 4096 limit', longSend.calls.every(call => bodyOf(call).text.length <= 4096), longSend.calls.map(c => bodyOf(c).text.length).join(','))
check('the split keeps the whole text', longSend.calls.map(call => bodyOf(call).text).join(' ').includes('tail'))

const mentionSend = adapterOf({})
await mentionSend.adapter.send({ chat: { id: '555' } }, [{ kind: 'mention', username: 'ada' }, { kind: 'text', text: 'look' }])
check('mention and text merge into one bubble', methodsOf(mentionSend.calls).join(',') === 'sendMessage' && bodyOf(mentionSend.calls[0]).text === '@ada look', JSON.stringify(bodyOf(mentionSend.calls[0])?.text))
const silentMention = adapterOf({})
await silentMention.adapter.send({ chat: { id: '555' } }, [{ kind: 'mention', id: '999' }])
check('a mention with no username is skipped, not guessed at', silentMention.calls.length === 0 && silentMention.logger.lines.some(line => line.includes('mention 999')), JSON.stringify(silentMention.logger.lines))

const urlSend = adapterOf({})
await urlSend.adapter.send({ chat: { id: '555' } }, [{ kind: 'image', url: 'https://example.com/a.png' }])
check('image url becomes sendPhoto with the url', methodsOf(urlSend.calls).join(',') === 'sendPhoto' && bodyOf(urlSend.calls[0]).photo === 'https://example.com/a.png', JSON.stringify(bodyOf(urlSend.calls[0])))
const fileIdSend = adapterOf({})
await fileIdSend.adapter.send({ chat: { id: '555' } }, [{ kind: 'image', fileId: 'AgACAQ' }])
check('a Telegram file_id round-trips without an upload', bodyOf(fileIdSend.calls[0]).photo === 'AgACAQ' && typeof fileIdSend.calls[0].body === 'string', JSON.stringify(bodyOf(fileIdSend.calls[0])))

const localSend = adapterOf({})
await localSend.adapter.send({ chat: { id: '555' } }, [{ kind: 'image', file: photoFile }])
check('a local image uploads as multipart', localSend.calls[0].body instanceof FormData, typeof localSend.calls[0].body)
const uploaded = localSend.calls[0].body?.get?.('photo')
check('the uploaded part carries the file name', uploaded?.name === 'photo.jpg', uploaded?.name)
check('the uploaded part carries the bytes', uploaded?.size === 1200, uploaded?.size)
check('fetch keeps the multipart boundary (no hand-set content-type)', localSend.calls[0].headers['content-type'] === undefined, JSON.stringify(localSend.calls[0].headers))
check('multipart chat_id is the target chat', localSend.calls[0].body?.get?.('chat_id') === '555')

const kindSend = adapterOf({})
await kindSend.adapter.send({ chat: { id: '555' } }, [
  { kind: 'voice', file: oggFile }, { kind: 'voice', file: wavFile }, { kind: 'video', url: 'https://example.com/v.mp4' },
  { kind: 'file', file: pdfFile }, { kind: 'sticker', file: photoFile },
])
check('ogg voice -> sendVoice', kindSend.calls.filter(c => c.method === 'sendVoice').length === 1, methodsOf(kindSend.calls).join(','))
check('wav voice degrades to sendAudio with a warning', kindSend.calls.filter(c => c.method === 'sendAudio').length === 1 && kindSend.logger.lines.some(line => line.includes('audio file instead')), methodsOf(kindSend.calls).join(','))
check('video -> sendVideo', methodsOf(kindSend.calls).includes('sendVideo'))
check('file -> sendDocument', methodsOf(kindSend.calls).includes('sendDocument'))
check('sticker -> sendPhoto (sendSticker wants webp/tgs)', methodsOf(kindSend.calls).filter(c => c === 'sendPhoto').length === 1, methodsOf(kindSend.calls).join(','))
check('no sendSticker request is made', !methodsOf(kindSend.calls).includes('sendSticker'))

const quoteSend = adapterOf({})
const quoteBack = await quoteSend.adapter.send(replyInbound, [{ kind: 'quote', id: '42' }, { kind: 'text', text: 'first' }, { kind: 'image', url: 'https://example.com/a.png' }, { kind: 'text', text: 'second' }])
check('quote decorates the first call only', bodyOf(quoteSend.calls[0]).reply_to_message_id === 42 && quoteSend.calls.length === 3 && quoteSend.calls.slice(1).every(call => bodyOf(call).reply_to_message_id === undefined), JSON.stringify(quoteSend.calls.map(c => bodyOf(c))))
check('part order is preserved across separate messages', methodsOf(quoteSend.calls).join(',') === 'sendMessage,sendPhoto,sendMessage', methodsOf(quoteSend.calls).join(','))
check('every sent message comes back for a later edit', quoteBack.length === 3, JSON.stringify(quoteBack))
const mergedText = adapterOf({})
await mergedText.adapter.send({ chat: { id: '555' } }, [{ kind: 'text', text: 'one' }, { kind: 'text', text: 'two' }])
check('two text parts are one bubble, not two messages', mergedText.calls.length === 1 && bodyOf(mergedText.calls[0]).text === 'one\ntwo', JSON.stringify(bodyOf(mergedText.calls[0] ?? {})))
const paramSend = adapterOf({ quoteMode: 'parameters' })
await paramSend.adapter.send(replyInbound, [{ kind: 'quote', id: '42' }, { kind: 'text', text: 'first' }])
check('quoteMode parameters sends reply_parameters.message_id', bodyOf(paramSend.calls[0]).reply_parameters?.message_id === 42 && bodyOf(paramSend.calls[0]).reply_to_message_id === undefined, JSON.stringify(bodyOf(paramSend.calls[0])))
const badQuote = adapterOf({})
await badQuote.adapter.send({ chat: { id: '555' } }, [{ kind: 'quote', id: 'telegram:private:555' }, { kind: 'text', text: 'still sent' }])
check('a non-numeric quote is dropped rather than poisoning the send', bodyOf(badQuote.calls[0]).reply_to_message_id === undefined && bodyOf(badQuote.calls[0]).text === 'still sent', JSON.stringify(bodyOf(badQuote.calls[0])))
check('options.replyTo works for a proactive quote', (await (async () => { const s = adapterOf({}); await s.adapter.send({ chat: { id: '555' } }, [{ kind: 'text', text: 'hi' }], { replyTo: 77 }); return bodyOf(s.calls[0]) })()).reply_to_message_id === 77)

const targetSend = adapterOf({})
await targetSend.adapter.send('telegram:group:-1001234567890', [{ kind: 'text', text: 'proactive' }])
await targetSend.adapter.send('555', [{ kind: 'text', text: 'bare id' }])
await targetSend.adapter.send({ raw: photoUpdate }, [{ kind: 'text', text: 'from raw' }])
check('a scheduler chatKey is a valid target', bodyOf(targetSend.calls[0]).chat_id === '-1001234567890', JSON.stringify(bodyOf(targetSend.calls[0])))
check('a bare chat id is a valid target', bodyOf(targetSend.calls[1]).chat_id === '555')
check('a raw update is a valid target', bodyOf(targetSend.calls[2]).chat_id === '-1')
const noTarget = adapterOf({})
check('a send with no chat id fails loudly', (await catchOf(() => noTarget.adapter.send({}, [{ kind: 'text', text: 'x' }])))?.message.includes('chat id'))

const partsOfKind = {
  text: { kind: 'text', text: 'x' }, quote: { kind: 'quote', id: '1' }, mention: { kind: 'mention', username: 'ada' },
  image: { kind: 'image', url: 'https://example.com/a.png' }, voice: { kind: 'voice', url: 'https://example.com/v.ogg' },
  video: { kind: 'video', url: 'https://example.com/v.mp4' }, file: { kind: 'file', url: 'https://example.com/f.pdf' },
  sticker: { kind: 'sticker', url: 'https://example.com/s.png' },
  face: { kind: 'face', id: 178 },
}
const everyKind = adapterOf({})
const delta = new Map()
for (const kind of PART_KINDS) {
  const before = everyKind.calls.length
  const warned = everyKind.logger.lines.length
  await everyKind.adapter.send({ chat: { id: '555' } }, [partsOfKind[kind]])
  delta.set(kind, { calls: everyKind.calls.length - before, notes: everyKind.logger.lines.length - warned })
}
// quote decorates an existing request instead of making one; face has no Telegram counterpart at all, so the
// contract it must satisfy is a loud refusal, not a send. Silent dropping is what this check exists to catch,
// and face was the kind that would have slipped through it.
check('every part kind maps to exactly one request; quote decorates, face is refused with a reason',
  PART_KINDS.every(kind => {
    const d = delta.get(kind)
    if (kind === 'quote') return d.calls === 0
    if (kind === 'face') return d.calls === 0 && d.notes >= 1
    return d.calls === 1
  }), JSON.stringify([...delta]))
check('the face refusal names the kind', everyKind.logger.lines.some(line => line.includes('face')), JSON.stringify(everyKind.logger.lines.slice(-4)))
const bogus = adapterOf({})
await bogus.adapter.send({ chat: { id: '555' } }, [{ kind: 'json_card', url: 'https://example.com/x' }])
check('an out-of-vocabulary kind is refused with a warning, not silently', bogus.calls.length === 0 && bogus.logger.lines.some(line => line.includes('json_card')), JSON.stringify(bogus.logger.lines))
await bogus.adapter.send({ chat: { id: '555' } }, [{ kind: 'image' }])
check('a media part with no source is refused with a warning', !bogus.calls.some(c => c.method === 'sendPhoto') && bogus.logger.lines.some(line => line.includes('no file, url or file_id')))

console.log('\n6) declared capabilities match the requests actually made')
const mix = [
  { kind: 'quote', id: '42' }, { kind: 'text', text: 'note' }, { kind: 'image', file: photoFile }, { kind: 'image', url: 'https://example.com/a.png' },
]
const noQuote = adapterOf({ capabilities: { quote: false } })
await noQuote.adapter.send(replyInbound, mix)
check('quote:false sends nothing with a reply target', noQuote.calls.every(call => bodyOf(call).reply_to_message_id === undefined && bodyOf(call).reply_parameters === undefined), JSON.stringify(noQuote.calls.map(c => bodyOf(c))))
check('quote:false says why it dropped the quote', noQuote.logger.lines.some(line => line.includes('quote refused')), JSON.stringify(noQuote.logger.lines))
const noLocal = adapterOf({ capabilities: { mediaLocal: false } })
await noLocal.adapter.send({ chat: { id: '555' } }, mix)
check('mediaLocal:false uploads no file', noLocal.calls.every(call => !(call.body instanceof FormData)), methodsOf(noLocal.calls).join(','))
check('mediaLocal:false warns instead of dropping silently', noLocal.logger.lines.some(line => line.includes('local image refused')))
const noUrl = adapterOf({ capabilities: { mediaUrl: false } })
await noUrl.adapter.send({ chat: { id: '555' } }, mix)
check('mediaUrl:false sends no url media', noUrl.calls.every(call => { const b = bodyOf(call); return ![b.photo, b.video, b.document, b.audio, b.voice].some(value => typeof value === 'string' && /^https?:/.test(value)) }), JSON.stringify(noUrl.calls.map(c => bodyOf(c))))
const noEdit = adapterOf({ capabilities: { editMessage: false } })
const editError = await catchOf(() => noEdit.adapter.editMessage({ chatId: '555', messageId: 1 }, 'x'))
check('editMessage:false throws rather than calling editMessageText', /editMessage is not declared/.test(editError?.message ?? ''), editError?.message)
check('editMessage:false makes no request at all', noEdit.calls.length === 0, methodsOf(noEdit.calls).join(','))
const noTyping = adapterOf({ capabilities: { typingIndicator: false } })
const typingError = await catchOf(() => noTyping.adapter.setTyping({ chat: { id: '555' } }))
check('typingIndicator:false throws rather than calling sendChatAction', /typingIndicator is not declared/.test(typingError?.message ?? ''), typingError?.message)
check('typingIndicator:false makes no request at all', noTyping.calls.length === 0)
check('fitToCapabilities agrees with the declared list', fitToCapabilities(noLocal.adapter, mix).length === 3 && fitToCapabilities(adapter, mix).length === 4, `${fitToCapabilities(noLocal.adapter, mix).length} vs 3`)
// The real adapter declares builtInFaces:false, so face is the one vocabulary item it must refuse - and it
// must refuse it by name. "refuses nothing" was true before face existed; keeping that assertion would have
// meant pretending the capability list does not mean anything.
const tgParts = PART_KINDS.map(kind => partsOfKind[kind])
const tgRefused = []
const tgKept = fitToCapabilities(adapter, tgParts, { onRefused: error => tgRefused.push(String(error.message)) })
check('fitToCapabilities on the real adapter keeps all it declares and refuses only face, naming it',
  tgKept.length === PART_KINDS.length - 1 && !tgKept.some(part => part.kind === 'face')
  && tgRefused.some(message => message.includes('built-in QQ faces')),
  `kept ${tgKept.length}/${PART_KINDS.length}, refused: ${JSON.stringify(tgRefused)}`)

console.log('\n7) long polling')
const polled = adapterOf({ respond: method => (method === 'getUpdates' ? { ok: true, result: [{ update_id: 20, message: privateText.message }, { update_id: 21, message: groupText.message }] } : undefined) })
const firstPoll = await polled.adapter.poll({ timeout: 30, limit: 50 })
check('poll returns the updates', firstPoll.updates.length === 2, JSON.stringify(firstPoll.updates))
check('poll asks for getUpdates', polled.calls[0].method === 'getUpdates')
check('timeout and limit travel to the request', bodyOf(polled.calls[0]).timeout === 30 && bodyOf(polled.calls[0]).limit === 50, JSON.stringify(bodyOf(polled.calls[0])))
check('offset advances past the highest update_id', firstPoll.offset === 22, String(firstPoll.offset))
await polled.adapter.poll()
check('the next poll starts from the advanced offset', bodyOf(polled.calls[1]).offset === 22, JSON.stringify(bodyOf(polled.calls[1])))
check('pollOffset() reports the cursor', polled.adapter.pollOffset() === 22)
const clamped = adapterOf({})
await clamped.adapter.poll({ timeout: 900, limit: 5000 })
check('timeout is clamped to the Bot API long-poll range', bodyOf(clamped.calls[0]).timeout === 50 && bodyOf(clamped.calls[0]).limit === 100, JSON.stringify(bodyOf(clamped.calls[0])))
const filtered = adapterOf({})
await filtered.adapter.poll({ allowedUpdates: ['message'] })
check('allowed_updates is passed through', JSON.stringify(bodyOf(filtered.calls[0]).allowed_updates) === '["message"]', JSON.stringify(bodyOf(filtered.calls[0])))

const handledUpdates = []
const handlerThrows = adapterOf({ respond: method => (method === 'getUpdates' ? { ok: true, result: [{ update_id: 30, message: photoUpdate.message }] } : undefined) })
const second = await handlerThrows.adapter.poll({
  offset: 30,
  onUpdate: update => { handledUpdates.push(update.update_id); throw new Error('handler blew up') },
})
check('a throwing handler is counted, not fatal', second.failed === 1 && second.handled === 0)
check('the cursor still moves past a poisoned update', second.offset === 31, String(second.offset))
check('the handler failure is logged', handlerThrows.logger.lines.some(line => line.includes('poll handler failed')), JSON.stringify(handlerThrows.logger.lines))
const okHandler = adapterOf({ respond: method => (method === 'getUpdates' ? { ok: true, result: [{ update_id: 40, message: privateText.message }] } : undefined) })
const third = await okHandler.adapter.poll({ onUpdate: update => okHandler.adapter.parse(update) && null })
check('a clean handler reports handled', third.handled === 1 && third.failed === 0)
const polledProjection = update => { const parsed = okHandler.adapter.parse(update); return [parsed.id, parsed.chatKey, parsed.senderKey, parsed.text, parsed.atMe, JSON.stringify(parsed.segments)].join('|') }
check('a polled update parses into the same Inbound as a webhook one', polledProjection({ update_id: 40, message: privateText.message }) === polledProjection(privateText), `${polledProjection({ update_id: 40, message: privateText.message })} != ${polledProjection(privateText)}`)

const conflicted = adapterOf({ respond: () => ({ ok: false, status: 409, error_code: 409, description: 'Conflict: terminated by other getUpdates request' }) })
const conflictError = await catchOf(() => conflicted.adapter.poll())
check('getUpdates 409 explains the webhook conflict', /deleteWebhook/.test(conflictError?.message ?? ''), conflictError?.message)

console.log('\n8) edit, typing, identity')
const editSend = adapterOf({})
await editSend.adapter.setTyping({ chat: { id: '555' } })
check('setTyping calls sendChatAction typing', bodyOf(editSend.calls[0]).action === 'typing' && editSend.calls[0].method === 'sendChatAction', JSON.stringify(bodyOf(editSend.calls[0])))
check('an unknown chat action is refused', (await catchOf(() => editSend.adapter.setTyping({ chat: { id: '555' } }, 'launch_missiles'))) !== null && !editSend.calls.some(c => bodyOf(c).action === 'launch_missiles'))
await editSend.adapter.editMessage({ chatId: '555', messageId: 9001 }, '**edited**')
check('editMessage sends editMessageText with plain text', editSend.calls.some(call => call.method === 'editMessageText' && bodyOf(call).text === 'edited'), JSON.stringify(editSend.calls.map(c => [c.method, bodyOf(c).text])))
check('editMessageText carries the message id', bodyOf(editSend.calls.at(-1)).message_id === 9001)
const tooLong = adapterOf({})
const longEdit = await catchOf(() => tooLong.adapter.editMessage({ chatId: '555', messageId: 1 }, 'y'.repeat(5000)))
check('an over-limit edit fails instead of being truncated silently', /4096/.test(longEdit?.message ?? ''), longEdit?.message)
check('the over-limit edit sent no request', tooLong.calls.length === 0)
const unchanged = adapterOf({ respond: method => (method === 'editMessageText' ? { ok: false, status: 400, error_code: 400, description: 'Bad Request: message is not modified: specified new message content is the same as the current one' } : undefined) })
check('an unchanged stream edit is not an error', (await unchanged.adapter.editMessage({ chatId: '555', messageId: 1 }, 'same')) === null)

const identity = adapterOf({ respond: method => (method === 'getMe' ? { ok: true, result: { id: 999, is_bot: true, username: 'echo_bot', first_name: 'Echo' } } : undefined) })
check('discoverSelf learns the bot id', await identity.adapter.discoverSelf() === '999')
check('discoverSelf caches the username for mention matching', identity.adapter.self().username === 'echo_bot')
check('after discoverSelf, a bare @echo_bot mention wakes', identity.adapter.parse(groupText).atMe === true)
check('the relay probe get_login_info lands on getMe', identity.calls[0].method === 'getMe', methodsOf(identity.calls).join(','))
const loginAlias = adapterOf({ respond: method => (method === 'getMe' ? { ok: true, result: { id: 4242, username: 'other' } } : undefined) })
const loginData = await loginAlias.adapter.call('get_login_info', {})
check('the relay legacy probe reaches getMe, not a 404 path', loginAlias.calls[0]?.method === 'getMe', methodsOf(loginAlias.calls).join(','))
check('and it returns the telegram identity', loginData?.id === 4242, JSON.stringify(loginData))

console.log('\n9) webhook registration')
const hooked = adapterOf({ respond: method => (method === 'setWebhook' ? { ok: true, result: true } : undefined) })
await hooked.adapter.setWebhook('https://example.invalid/telegram')
check('setWebhook is called with the url', bodyOf(hooked.calls[0]).url === 'https://example.invalid/telegram', JSON.stringify(bodyOf(hooked.calls[0])))
check('setWebhook registers the secret token it will verify', bodyOf(hooked.calls[0]).secret_token === WEBHOOK_SECRET)
check('setWebhook logs that a secret is in use without printing it', hooked.logger.lines.some(line => line.includes('secret token') && !line.includes(WEBHOOK_SECRET)), JSON.stringify(hooked.logger.lines))
const bareHook = adapterOf({ webhookSecretEnv: 'TELEGRAM_TEST_UNSET', respond: () => ({ ok: true, result: true }) })
await bareHook.adapter.setWebhook('https://example.invalid/telegram')
check('a webhook without a secret is announced as unauthenticated', bareHook.logger.lines.some(line => line.includes('WITHOUT secret_token')), JSON.stringify(bareHook.logger.lines))
check('and no secret_token field is invented', bodyOf(bareHook.calls[0]).secret_token === undefined)
const removed = adapterOf({ respond: () => ({ ok: true, result: true }) })
await removed.adapter.deleteWebhook({ dropPendingUpdates: true })
check('deleteWebhook clears the registration so polling can run', removed.calls[0]?.method === 'deleteWebhook' && bodyOf(removed.calls[0]).drop_pending_updates === true, JSON.stringify(bodyOf(removed.calls[0] ?? {})))

console.log('\n10) upload limits')
const capped = adapterOf({ maxUploadBytes: { image: 10 } })
const capError = await catchOf(() => capped.adapter.send({ chat: { id: '555' } }, [{ kind: 'image', file: photoFile }]))
check('an over-cap file is refused before the request', /over the 10 byte limit/.test(capError?.message ?? ''), capError?.message)
check('the refusal names the file, not a path-dependent secret', capError?.message.includes('photo.jpg'))
check('no upload reached the fake api', capped.calls.length === 0)
const missing = adapterOf({})
check('a missing local file raises a clear error', (await catchOf(() => missing.adapter.send({ chat: { id: '555' } }, [{ kind: 'image', file: path.join(media, 'nope.png') }]))) !== null)

console.log('\n11) credential discipline')
const noisy = adapterOf({ respond: method => (method === 'sendMessage' ? { ok: false, status: 400, error_code: 400, description: `Bad Request: the token ${BOT_TOKEN} is not valid for this chat` } : undefined) })
const noisyError = await catchOf(() => noisy.adapter.send({ chat: { id: '555' } }, [{ kind: 'text', text: 'x' }]))
check('an API echo of the token is redacted in the thrown error', !noisyError?.message.includes(BOT_TOKEN) && noisyError?.message.includes('[token]'), noisyError?.message)
check('the error is host + method, not a URL with a path', noisyError?.message.includes('https://api.telegram.org/sendMessage'), noisyError?.message)
const transport = createTelegramAdapter({
  botToken: BOT_TOKEN,
  fetchImpl: async url => { throw new TypeError(`fetch failed: ${url}`) },
  log: loggerOf('transport'),
})
const transportError = await catchOf(() => transport.send({ chat: { id: '555' } }, [{ kind: 'text', text: 'x' }]))
check('a transport failure never repeats the request URL', !transportError?.message.includes(BOT_TOKEN) && transportError?.message.includes('https://api.telegram.org/sendMessage'), transportError?.message)
const credentialless = adapterOf({ botToken: undefined, botTokenEnv: 'TELEGRAM_TEST_UNSET' })
const noTokenError = await catchOf(() => credentialless.adapter.send({ chat: { id: '1' } }, [{ kind: 'text', text: 'x' }]))
check('no token: send fails before any request', noTokenError !== null && credentialless.calls.length === 0, methodsOf(credentialless.calls).join(','))
check('no token: the failure names the variable to set', /no bot token \(set TELEGRAM_TEST_UNSET/.test(noTokenError?.message ?? ''), noTokenError?.message)
check('no token: poll fails the same way, with no request', (await catchOf(() => credentialless.adapter.poll())) !== null && credentialless.calls.length === 0)
const localApi = adapterOf({ apiBase: 'http://127.0.0.1:8081/' })
await localApi.adapter.send({ chat: { id: '555' } }, [{ kind: 'text', text: 'x' }])
check('a self-hosted Bot API server is supported', localApi.calls[0].url === `http://127.0.0.1:8081/bot${BOT_TOKEN}/sendMessage`, localApi.calls[0].url)
const tokenInUrl = adapterOf({})
await tokenInUrl.adapter.send({ chat: { id: '555' } }, [{ kind: 'text', text: 'x' }])
const requestUrl = new URL(tokenInUrl.calls[0].url)
check('the token appears only in the request path, exactly once', requestUrl.pathname === `/bot${BOT_TOKEN}/sendMessage` && tokenInUrl.calls[0].url.split(BOT_TOKEN).length === 2, requestUrl.pathname)
check('the token is never in a query string, fragment or userinfo', requestUrl.origin === 'https://api.telegram.org' && requestUrl.search === '' && requestUrl.hash === '' && requestUrl.username === '', requestUrl.href)
check('no request body carries the token', tokenInUrl.calls.every(call => typeof call.body !== 'string' || !call.body.includes(BOT_TOKEN)))

console.log('\n12) webhook -> parse -> fit -> send, the relay path end to end')
const roundTrip = adapterOf({ selfUsername: 'echo_bot', respond: method => (method === 'getUpdates' ? { ok: true, result: [] } : undefined) })
const rawBody = Buffer.from(JSON.stringify(groupText))
check('the webhook delivery authenticates', roundTrip.adapter.verifyWebhook(rawBody, { 'x-telegram-bot-api-secret-token': WEBHOOK_SECRET, 'content-type': 'application/json' }) === true)
const relayInbound = roundTrip.adapter.parse(JSON.parse(rawBody.toString('utf8')), { selfUin: '' })
const relayParts = fitToCapabilities(roundTrip.adapter, [
  { kind: 'quote', id: relayInbound.id }, { kind: 'text', text: '## reply\n**with** markup' }, { kind: 'image', url: 'https://example.com/a.png' },
])
await roundTrip.adapter.send(relayInbound, relayParts)
check('one group mention wakes the pipeline', relayInbound.atMe === true)
check('a text message and a photo go out, the quote decorates the first', methodsOf(roundTrip.calls).join(',') === 'sendMessage,sendPhoto', methodsOf(roundTrip.calls).join(','))
check('the quote references the inbound message id', bodyOf(roundTrip.calls[0]).reply_to_message_id === 43, JSON.stringify(bodyOf(roundTrip.calls[0])))
check('and the model markup arrives as plain text', bodyOf(roundTrip.calls[0]).text === 'reply\nwith markup' && !/[#*]/.test(bodyOf(roundTrip.calls[0]).text), JSON.stringify(bodyOf(roundTrip.calls[0]).text))

console.log('\n13) proactive capability is what core/schedule.mjs gates on')
const clockStart = Date.parse('2026-01-01T09:00:00Z')
let clock = clockStart
const proactive = adapterOf({})
const schedule = createScheduler({
  store: tmp, sender: async (chatKey, text) => proactive.adapter.send(chatKey, [{ kind: 'text', text }]),
  isAllowed: () => true, capabilities: proactive.adapter.capabilities, log: loggerOf('scheduler'), now: () => clock,
})
const task = schedule.create({ chatKey: 'telegram:private:555', at: '2026-01-01 09:05', text: 'stand up' })
check('a telegram chatKey is a schedulable destination', Boolean(task?.id), JSON.stringify(task))
clock = clockStart + 6 * 60_000
await schedule.tick()
check('the due task reached Telegram with the chat id split from the chatKey', bodyOf(proactive.calls[0])?.chat_id === '555' && bodyOf(proactive.calls[0]).text === 'stand up', JSON.stringify(proactive.calls.map(c => bodyOf(c))))
const notProactive = adapterOf({ capabilities: { proactive: false } })
const scheduleError = await catchOf(async () => createScheduler({
  store: tmp, sender: async () => {}, isAllowed: () => true, capabilities: notProactive.adapter.capabilities, log: loggerOf('scheduler-2'), now: () => clock,
}).create({ chatKey: 'telegram:private:555', at: '2026-01-01 09:05', text: 'nope' }))
check('capabilities.proactive:false blocks the schedule the core already blocks on', /proactively/.test(scheduleError?.message ?? ''), scheduleError?.message)
check('and no telegram request was made for it', notProactive.calls.length === 0)

console.log('\n14) credential audit over everything this suite produced')
const leaked = [...seenLogs, ...seenErrors].filter(line => line.includes(BOT_TOKEN) || line.includes(WEBHOOK_SECRET))
check('no log line or error message contains the bot token or the webhook secret', leaked.length === 0, leaked.join(' || ').slice(0, 300))
check('every request this suite made went to the configured api base only', allUrls.every(url => /^https:\/\/api\.telegram\.org\/bot[^/]+\/[a-zA-Z]+$/.test(url) || /^http:\/\/127\.0\.0\.1:8081\/bot[^/]+\/[a-zA-Z]+$/.test(url)), String(new Set(allUrls.filter(url => !/^https:\/\/api\.telegram\.org\/bot[^/]+\/[a-zA-Z]+$/.test(url))).values()))
check('the suite never touched anything but the fake fetch', allUrls.length > 0 && allUrls.every(url => url.includes('/bot')))

rmSync(tmp, { recursive: true, force: true })
console.log(`\n${failures.length === 0 ? 'ALL CHECKS PASSED' : `${failures.length} CHECK(S) FAILED`}`)
for (const failure of failures) console.log(' - ' + failure)
process.exit(failures.length === 0 ? 0 : 1)
