// Offline tests for the speech layer: TTS/ASR provider abstraction, the outbound-only guardrail, the shared
// media-roots whitelist, multipart field names, and the rule that an unconfigured capability sends nothing.
//
//   node tests/speech_test.mjs
//
// Everything runs against an injected fake fetch that records method, url, headers and body. No provider was
// contacted for real, so "works against service X" is explicitly out of scope here - what is verified is the
// request shape, the guardrails, and where bytes are allowed to land on disk.
import { createSpeech, providerType, resolveSpeechConfig, speechConfigured } from '../qq-bot/core/speech.mjs'
import { underRoots } from '../qq-bot/core/media.mjs'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const failures = []
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else { failures.push(label); console.log(`  FAIL ${label} ${detail}`) }
}
const quiet = { info () {}, warn () {}, error () {}, debug () {} }

const tmp = mkdtempSync(path.join(os.tmpdir(), 'speech-'))
const media = path.join(tmp, 'media')
const outside = path.join(tmp, 'outside')
mkdirSync(media, { recursive: true })
mkdirSync(outside, { recursive: true })
const AUDIO = [0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x2a]
writeFileSync(path.join(media, 'say.wav'), Buffer.from([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]))
writeFileSync(path.join(outside, 'private.wav'), Buffer.from('PRIVATE-DATA'))

const requests = []
const record = (url, init = {}) => requests.push({ url: String(url), method: init.method, headers: init.headers ?? {}, body: init.body })
const jsonOk = body => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body), arrayBuffer: async () => new Uint8Array() })
const binaryOk = type => ({ ok: true, status: 200, headers: { get: () => type }, json: async () => null, text: async () => '', arrayBuffer: async () => Uint8Array.from(AUDIO) })
const httpError = (status, body) => ({ ok: false, status, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body), arrayBuffer: async () => new Uint8Array() })

const OPENAI_TTS = { type: 'openai', baseURL: 'https://tts.example.com/v1', model: 'tts-1', voice: 'nova', apiKeyEnv: 'TTS_TEST_KEY' }
const OPENAI_ASR = { type: 'openai', baseURL: 'https://asr.example.com/v1', model: 'whisper-1', apiKeyEnv: 'ASR_TEST_KEY' }
process.env.TTS_TEST_KEY = 'sk-TTSSCRET-DoNotLog'
process.env.ASR_TEST_KEY = 'sk-ASRSECRET-DoNotLog'

console.log('1) an unconfigured capability sends nothing at all')
let sent = requests.length
check('no provider at all', (await createSpeech({ mediaRoots: [media], log: quiet, fetchImpl: async () => { record(); return jsonOk({}) } }).synthesize('hi', { forOutbound: true })).available === false)
check('type none', speechConfigured({ type: 'none', baseURL: 'https://x', model: 'm' }) === false)
check('a baseURL with no model is not enough for openai', speechConfigured({ type: 'openai', baseURL: 'https://x' }) === false)
check('providerType falls back to none for anything unknown', providerType({ type: 'websocket' }) === 'none')
const nothing = createSpeech({ mediaRoots: [media], log: quiet, fetchImpl: async () => { record(); return jsonOk({}) } })
check('ttsConfigured is false', nothing.ttsConfigured() === false)
check('synthesize declines', (await nothing.synthesize('hi', { forOutbound: true })).available === false)
check('transcribe declines', (await nothing.transcribe({ file: path.join(media, 'say.wav') })).available === false)
check('and not one request left the process', requests.length === sent, `${sent} then ${requests.length}`)
check('reasons name the config keys to set', /tts.type/.test((await nothing.synthesize('hi', { forOutbound: true })).reason))

console.log('\n2) the outbound guardrail: only bot-authored text is spoken')
const guarded = createSpeech({ tts: OPENAI_TTS, mediaRoots: [media], log: quiet, fetchImpl: async (url, init) => { record(url, init); return binaryOk('audio/mpeg') } })
sent = requests.length
const stranger = await guarded.synthesize('帮我读一下这段话', { forOutbound: false })
check('text the bot did not write is refused', stranger.available === false && /did not author/.test(stranger.reason), JSON.stringify(stranger))
const implicit = await guarded.synthesize('some text')
check('omitting forOutbound is a refusal, not a default-on', implicit.available === false)
check('a refusal never synthesizes', (await guarded.synthesize('', { forOutbound: true })).available === false)
check('an over-long string is refused before the request', (await guarded.synthesize('x'.repeat(900), { forOutbound: true })).available === false)
check('none of those reached the network', requests.length === sent, `${sent} then ${requests.length}`)
check('refusals are counted for /status', guarded.stats().refused >= 4, JSON.stringify(guarded.stats()))

console.log('\n3) openai TTS: POST /audio/speech, bytes land inside mediaRoots')
const spoken = await guarded.synthesize('今天天气不错', { forOutbound: true })
const ttsRequest = requests.at(-1)
check('a voice part comes back', spoken.available === true && spoken.part?.kind === 'voice', JSON.stringify(spoken))
check('the request went to /audio/speech', ttsRequest.method === 'POST' && ttsRequest.url === 'https://tts.example.com/v1/audio/speech', ttsRequest.url)
check('the key is a header, not part of the url', ttsRequest.headers.authorization === 'Bearer sk-TTSSCRET-DoNotLog' && !ttsRequest.url.includes('sk-TTSSCRET'))
const ttsBody = JSON.parse(ttsRequest.body)
check('the body carries input, model and voice', ttsBody.input === '今天天气不错' && ttsBody.model === 'tts-1' && ttsBody.voice === 'nova', JSON.stringify(ttsBody))
check('no key in the body', !ttsRequest.body.includes('sk-TTSSCRET'))
check('the file sits under a media root', underRoots(spoken.file, [media]) === path.resolve(spoken.file), spoken.file)
check('the file exists with the provider bytes', existsSync(spoken.file) && readFileSync(spoken.file).equals(Buffer.from(AUDIO)))
check('the name is derived from the text, voice and model', /tts-nova-tts-1-[0-9a-f]{12}\.mp3$/.test(path.basename(spoken.file)), path.basename(spoken.file))
const cached = await guarded.synthesize('今天天气不错', { forOutbound: true })
check('the same text reuses the file instead of re-synthesizing', cached.available === true && cached.cached === true && requests.filter(r => r.url.includes('/audio/speech')).length === 1, JSON.stringify(cached))

console.log('\n4) generated names cannot steer the path')
const nasty = createSpeech({
  tts: { ...OPENAI_TTS, voice: '../../windows', model: 'a/b..c' },
  mediaRoots: [media],
  log: quiet,
  fetchImpl: async (url, init) => { record(url, init); return binaryOk('audio/mpeg') },
})
const nastyResult = await nasty.synthesize('path traversal attempt', { forOutbound: true })
check('a hostile voice or model is slugged, not joined', nastyResult.available === true && !path.basename(nastyResult.file).includes('..'), path.basename(nastyResult.file ?? ''))
check('and still lands under the roots', underRoots(nastyResult.file, [media]) === path.resolve(nastyResult.file), nastyResult.file)
sent = requests.length
const escapedOut = await guarded.synthesize('somewhere else', { forOutbound: true, dir: outside })
check('an output dir outside the roots is refused without a request', escapedOut.available === false && /outside it|mediaRoots is empty/.test(escapedOut.reason) && requests.length === sent, JSON.stringify(escapedOut))
const escapedUp = await guarded.synthesize('up two levels', { forOutbound: true, dir: path.join(media, '..', '..', 'evil') })
check('a ../ output dir is refused too', escapedUp.available === false && requests.length === sent, JSON.stringify(escapedUp))

console.log('\n5) http TTS: url, base64 and raw-audio responses')
const httpUrl = createSpeech({ tts: { type: 'http', url: 'https://gateway.example.com/say' }, mediaRoots: [media], log: quiet, fetchImpl: async (url, init) => { record(url, init); return jsonOk({ url: 'https://cdn.example.com/a.mp3' }) } })
const urlResult = await httpUrl.synthesize('远程音频', { forOutbound: true })
check('a url response stays a url', urlResult.available === true && urlResult.part?.kind === 'voice' && urlResult.part.url === 'https://cdn.example.com/a.mp3', JSON.stringify(urlResult))
check('and nothing was written to disk for it', !urlResult.file)
const httpB64 = createSpeech({ tts: { type: 'http', url: 'https://gateway.example.com/say' }, mediaRoots: [media], log: quiet, fetchImpl: async (url, init) => { record(url, init); return jsonOk({ b64: Buffer.from(AUDIO).toString('base64') }) } })
const b64Result = await httpB64.synthesize('base64 音频', { forOutbound: true })
check('a base64 body is decoded into a rooted file', b64Result.available === true && underRoots(b64Result.file, [media]) && readFileSync(b64Result.file).equals(Buffer.from(AUDIO)), JSON.stringify(b64Result))
const httpRaw = createSpeech({ tts: { type: 'http', url: 'https://gateway.example.com/say' }, mediaRoots: [media], log: quiet, fetchImpl: async (url, init) => { record(url, init); return binaryOk('application/octet-stream') } })
check('raw audio bytes are accepted too', (await httpRaw.synthesize('原始字节', { forOutbound: true })).available === true)
const httpNone = createSpeech({ tts: { type: 'http', url: 'https://gateway.example.com/say' }, mediaRoots: [media], log: quiet, fetchImpl: async (url, init) => { record(url, init); return jsonOk({ message: 'no audio here' }) } })
check('a response with no audio says so instead of writing garbage', (await httpNone.synthesize('空响应', { forOutbound: true })).available === false)
const httpBadUrl = createSpeech({ tts: { type: 'http', url: 'https://gateway.example.com/say' }, mediaRoots: [media], log: quiet, fetchImpl: async (url, init) => { record(url, init); return jsonOk({ url: 'file:///c:/windows/win.ini' }) } })
check('a non-http audio url is refused', (await httpBadUrl.synthesize('坏 url', { forOutbound: true })).available === false)
check('the http form posts json, not multipart', JSON.parse(requests.at(-1).body).text !== undefined)

console.log('\n6) openai ASR: multipart with the documented field names')
const asr = createSpeech({ asr: OPENAI_ASR, mediaRoots: [media], log: quiet, fetchImpl: async (url, init) => { record(url, init); return jsonOk({ text: '你好，世界', usage: { tokens: 4 } }) } })
const transcribed = await asr.transcribe({ file: path.join(media, 'say.wav') })
const asrRequest = requests.at(-1)
check('the transcript comes back', transcribed.available === true && transcribed.text === '你好，世界', JSON.stringify(transcribed))
check('the request went to /audio/transcriptions', asrRequest.method === 'POST' && asrRequest.url === 'https://asr.example.com/v1/audio/transcriptions', asrRequest.url)
check('no key or token in the url', !/[?&](key|token|sig|signature|api_key)=/i.test(asrRequest.url) && !asrRequest.url.includes('sk-ASRSECRET'))
check('the body is a FormData, not a json string', asrRequest.body instanceof FormData, typeof asrRequest.body)
const form = asrRequest.body
check('the audio field is named file', form.get('file') instanceof Blob)
check('the file field carries the basename', (form.get('file')?.name ?? '') === 'say.wav', String(form.get('file')?.name))
check('the file field carries an audio mime', form.get('file')?.type === 'audio/wav', form.get('file')?.type)
check('the model field is sent', form.get('model') === 'whisper-1', String(form.get('model')))
check('the language field is only sent when configured', form.get('language') === null)
check('content-type is left to fetch so the boundary stays valid', !Object.keys(asrRequest.headers).some(name => name.toLowerCase() === 'content-type'), JSON.stringify(asrRequest.headers))
check('the key travels as a bearer header', asrRequest.headers.authorization === 'Bearer sk-ASRSECRET-DoNotLog')
const sized = await asr.transcribe({ file: path.join(media, 'say.wav') }, { language: 'zh' })
check('a language is passed through when asked for', requests.at(-1).body.get('language') === 'zh' && sized.available === true)

console.log('\n7) ASR guardrails: roots, size, and nothing sent')
sent = requests.length
const outsideAsr = await asr.transcribe({ file: path.join(outside, 'private.wav') })
check('a file outside the roots is never read or uploaded', outsideAsr.available === false && /outside the configured media roots/.test(outsideAsr.reason), JSON.stringify(outsideAsr))
const upAsr = await asr.transcribe({ file: path.join(media, '..', '..', 'escape.wav') })
check('a ../ path is refused after resolve', upAsr.available === false && requests.length === sent)
const tightAsr = createSpeech({ asr: { ...OPENAI_ASR, maxBytes: 4 }, mediaRoots: [media], log: quiet, fetchImpl: async (url, init) => { record(url, init); return jsonOk({ text: 'nope' }) } })
const tooBig = await tightAsr.transcribe({ file: path.join(media, 'say.wav') })
check('an over-sized recording is refused with the size in the message', tooBig.available === false && /8 bytes, over the 4 byte cap/.test(tooBig.reason), JSON.stringify(tooBig))
check('and it never reached the network', requests.length === sent, `${sent} then ${requests.length}`)
const emptyTarget = await asr.transcribe({})
check('an empty target is refused', emptyTarget.available === false && /nothing to transcribe/.test(emptyTarget.reason))
const urlAsr = await asr.transcribe({ url: 'https://cdn.example.com/voice.wav?X-Amz-Signature=SIGLEAK' })
check('a remote recording goes out as the url field', urlAsr.available === true && requests.at(-1).body.get('url')?.includes('voice.wav'))
check('the signed query is not echoed into any message', !JSON.stringify(urlAsr).includes('SIGLEAK'), JSON.stringify(urlAsr))

console.log('\n8) http ASR and provider failures')
const httpAsr = createSpeech({ asr: { type: 'http', url: 'https://gateway.example.com/asr' }, mediaRoots: [media], log: quiet, fetchImpl: async (url, init) => { record(url, init); return jsonOk({ text: '一段识别结果' }) } })
check('the json form works and names its endpoint', (await httpAsr.transcribe({ url: 'https://cdn.example.com/a.wav' })).text === '一段识别结果')
check('and posts json', typeof requests.at(-1).body === 'string' && JSON.parse(requests.at(-1).body).url !== undefined)
const brokenAsr = createSpeech({ asr: OPENAI_ASR, mediaRoots: [media], log: quiet, fetchImpl: async (url, init) => { record(url, init); return httpError(500, { error: { message: 'bad url https://x/y?X-Amz-Signature=LEAKME' } }) } })
const broken = await brokenAsr.transcribe({ file: path.join(media, 'say.wav') })
check('a 5xx degrades to available: false', broken.available === false && /http 500/.test(broken.reason), JSON.stringify(broken))
check('a signature inside a provider message is redacted', !broken.reason.includes('LEAKME'), broken.reason)
const hungTts = createSpeech({ tts: { ...OPENAI_TTS, timeoutMs: 10 }, mediaRoots: [media], log: quiet, fetchImpl: (url, init) => new Promise((resolve, reject) => {
  init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })))
}) })
const hung = await hungTts.synthesize('会超时的文本', { forOutbound: true })
check('a timeout is reported once and not retried', hung.available === false && /timed out after 10 ms/.test(hung.reason), JSON.stringify(hung))
const refused = createSpeech({ asr: OPENAI_ASR, mediaRoots: [media], log: quiet, fetchImpl: async () => { throw Object.assign(new Error('connect failed'), { cause: { code: 'ECONNREFUSED' } }) } })
const connectFailure = await refused.transcribe({ file: path.join(media, 'say.wav') })
check('a connection failure names the code, not the key', connectFailure.available === false && /ECONNREFUSED/.test(connectFailure.reason) && !connectFailure.reason.includes('sk-ASRSECRET'), connectFailure.reason)
const emptyAudio = createSpeech({ tts: OPENAI_TTS, mediaRoots: [media], log: quiet, fetchImpl: async (url, init) => { record(url, init); return { ok: true, status: 200, headers: { get: () => 'audio/mpeg' }, json: async () => null, text: async () => '', arrayBuffer: async () => new Uint8Array() } } })
check('an empty audio body is not written to disk', (await emptyAudio.synthesize('空音频', { forOutbound: true })).available === false)

console.log('\n9) config plumbing and stats')
const resolved = resolveSpeechConfig({ mediaRoots: [media], tts: { type: 'openai', baseURL: 'https://tts.example.com/v1', model: 'tts-1' } })
check('tts gets a default char cap', resolved.tts.maxChars === 500 && resolved.tts.responseFormat === 'mp3', JSON.stringify(resolved.tts))
check('asr gets a default size cap', resolved.asr.maxBytes === 16 * 1024 * 1024)
check('a configured outDir is honoured', resolveSpeechConfig({ tts: { outDir: media } }).speechOutDir === media)
check('voiceFileFor predicts the path without any request', (() => {
  const before = requests.length
  const predicted = guarded.voiceFileFor('今天天气不错')
  return requests.length === before && underRoots(predicted, [media]) && existsSync(predicted)
})())
check('stats count requests and caches, and a cache hit is not a request', guarded.stats().ttsRequests === 1 && guarded.stats().ttsCached === 1, JSON.stringify(guarded.stats()))
check('the tts directory really is inside the media root', statSync(path.join(media, 'tts')).isDirectory() && !existsSync(path.join(tmp, 'tts')))

rmSync(tmp, { recursive: true, force: true })
delete process.env.TTS_TEST_KEY
delete process.env.ASR_TEST_KEY
console.log(`\n${failures.length === 0 ? 'ALL CHECKS PASSED' : `${failures.length} CHECK(S) FAILED`}`)
for (const failure of failures) console.log(' - ' + failure)
process.exit(failures.length === 0 ? 0 : 1)
