// Offline tests for the media layer: sticker indexing, tagging economics, Chinese-capable lexical lookup,
// the shared path whitelist, and image understanding against an injected fetch. No network, no model, no
// QQ gateway: this is what CI runs to prove a caption model can never be tricked into reading a file the
// operator did not put in a sticker directory.
//
//   node tests/media_test.mjs
import { createStickerLibrary, hashFile, textTokens, underRoots } from '../qq-bot/core/media.mjs'
import { captionForParts, describeImage, endpointLabel, imageToDataUri, resolveVisionConfig } from '../qq-bot/core/vision.mjs'
import { loadStickers, parseRichReply } from '../qq-bot/outbound.mjs'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const failures = []
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else { failures.push(label); console.log(`  FAIL ${label} ${detail}`) }
}
const quiet = { info () {}, warn () {}, error () {}, debug () {} }

const tmp = mkdtempSync(path.join(os.tmpdir(), 'media-'))
const lib = path.join(tmp, 'stickers')
const outside = path.join(tmp, 'outside')
mkdirSync(lib, { recursive: true })
mkdirSync(outside, { recursive: true })
writeFileSync(path.join(lib, 'happy-dog.png'), 'PNG-BYTES-A')
writeFileSync(path.join(lib, 'thumb-up.gif'), 'GIF-BYTES-B')
writeFileSync(path.join(lib, 'manual.png'), 'PNG-BYTES-D')
writeFileSync(path.join(lib, 'notes.txt'), 'not an image')
writeFileSync(path.join(outside, 'secret.png'), 'SECRET-CONTENT')
// One hand-edited record (plus a field this module does not know about) and one record that tries to walk
// out of the directory. The library has to keep the first and drop the second.
writeFileSync(path.join(lib, 'stickers.json'), `${JSON.stringify([
  { file: 'manual.png', name: '老朋友', tags: ['怀旧'], note: 'set by hand' },
  { file: '../../secret.png', name: 'sneaky' },
], null, 2)}\n`)

console.log('1) index and tag, once per content hash')
const captionCalls = []
const captionFn = async file => {
  captionCalls.push(path.basename(file))
  if (file.endsWith('thumb-up.gif')) return { name: 'thumbs up', tags: ['yes', '同意'], alias: ['nice'] }
  return '一只开心大笑的柴犬，背景是草地'
}
const library = createStickerLibrary({ dirs: [lib], captionFn, log: quiet })
const stats = await library.refresh()
check('three images indexed, the .txt ignored', stats.files === 3, JSON.stringify(stats))
check('the model saw exactly the two untagged images', captionCalls.join(',') === 'happy-dog.png,thumb-up.gif', captionCalls.join(','))
check('non-image extensions are skipped', !library.entries().some(entry => entry.rel === 'notes.txt'))

const manifest = JSON.parse(readFileSync(path.join(lib, 'stickers.json'), 'utf8'))
const manualRecord = manifest.find(record => record.file === 'manual.png')
check('hand-edited name and tags survive', manualRecord?.name === '老朋友' && manualRecord?.tags?.join(',') === '怀旧', JSON.stringify(manualRecord))
check('fields this module does not know about survive', manualRecord?.note === 'set by hand', JSON.stringify(manualRecord))
check('auto-tagged records are marked as such', manifest.filter(record => record.tagged === 'auto').length === 2, JSON.stringify(manifest))
check('a content hash is recorded', /^[0-9a-f]{12}$/.test(manifest.find(record => record.file === 'happy-dog.png')?.hash ?? ''), JSON.stringify(manifest))
check('a manifest path that escapes the library is dropped', !manifest.some(record => String(record.file).includes('..')), JSON.stringify(manifest))
check('the manifest write left no temp file behind', readdirSync(lib).filter(name => name.endsWith('.tmp')).length === 0, readdirSync(lib).join(','))

console.log('\n2) re-indexing and duplicate bytes cost no model calls')
await library.refresh()
check('a second pass re-uses the manifest', captionCalls.length === 2, captionCalls.join(','))
copyFileSync(path.join(lib, 'happy-dog.png'), path.join(lib, 'happy-copy.png'))
const rescanned = await library.refresh()
check('identical bytes under a new name are not captioned again', captionCalls.length === 2, captionCalls.join(','))
check('and inherit the description of the original', rescanned.reused >= 1, JSON.stringify(rescanned))
check('the duplicate is searchable by the inherited description', library.find('柴犬').some(hit => hit.file === path.join(lib, 'happy-copy.png')))

console.log('\n3) lexical lookup, chinese included')
check('bigram query hits a description', library.find('开心').some(hit => hit.file === path.join(lib, 'happy-dog.png')), JSON.stringify(library.find('开心').map(hit => hit.name)))
check('identical content ranks as a tie, deterministically', library.find('开心').map(hit => hit.name).slice(0, 2).join(',') === 'happy-copy,happy-dog', JSON.stringify(library.find('开心').map(hit => [hit.name, hit.score])))
check('a single chinese character still hits', library.find('犬').length > 0)
check('tags are searchable in chinese', library.find('同意')[0]?.file === path.join(lib, 'thumb-up.gif'))
check('latin names are searchable', library.find('thumbs')[0]?.file === path.join(lib, 'thumb-up.gif'))
check('an exact name outranks a partial description hit', library.find('老朋友')[0]?.name === '老朋友')
check('an unmatched query returns nothing rather than guessing', library.find('zzqqxx').length === 0)
check('tokens split chinese into unigrams and bigrams', textTokens('开心大笑').has('开心') && textTokens('开心大笑').has('心大'))
check('short latin noise is not tokenized', !textTokens('a b cd').has('a') && textTokens('a b cd').has('cd'))

console.log('\n4) what the library hands back is a normalized part')
const suggested = library.suggest('来一个开心的表情吧')
check('suggest returns parts, not paths', suggested.length > 0 && suggested.every(part => part.kind === 'sticker'), JSON.stringify(suggested))
check('every suggested part stays inside the library', suggested.every(part => underRoots(part.file, [lib])), JSON.stringify(suggested))
const resolved = library.resolve('thumbs up')
check('resolve maps a name to a sticker part', resolved?.kind === 'sticker' && resolved?.file === path.join(lib, 'thumb-up.gif'), JSON.stringify(resolved))
check('resolve of an unknown name is null, not a guess', library.resolve('definitely-not-there') === null)

console.log('\n5) tagging: idempotent, forceful, and confined')
const beforeTagCalls = captionCalls.length
const again = await library.tag(path.join(lib, 'thumb-up.gif'))
check('re-tagging a known hash does not call the model', again.changed === false && captionCalls.length === beforeTagCalls, JSON.stringify(again))
const forced = await library.tag(path.join(lib, 'thumb-up.gif'), { force: true })
check('force re-tags and calls the model once', forced.ok && forced.changed && captionCalls.length === beforeTagCalls + 1, JSON.stringify(forced))
const manualTag = await library.tag(path.join(lib, 'manual.png'))
check('a hand-edited record is left alone without force', manualTag.changed === false && /already tagged|hand-edited/.test(manualTag.reason ?? ''), JSON.stringify(manualTag))
check('a hand-edited record never reached the model', !captionCalls.includes('manual.png'), captionCalls.join(','))
check('the hand-edited name is still resolvable', library.resolve('老朋友')?.file === path.join(lib, 'manual.png'))
const escaped = await library.tag(path.join(outside, 'secret.png'))
check('tagging a file outside the library is refused', escaped.ok === false && /outside the sticker directories/.test(escaped.reason ?? ''), JSON.stringify(escaped))
const traversal = await library.tag(path.join(lib, '..', '..', '..', 'escape.png'))
check('a ../ path is refused after resolve', traversal.ok === false && /outside the sticker directories/.test(traversal.reason ?? ''), JSON.stringify(traversal))
check('nothing was indexed or written for a refused path', !existsSync(path.join(tmp, 'escape.png')))
check('a non-image argument is refused rather than hashed', /not an image/.test((await library.tag(path.join(lib, 'notes.txt'))).reason ?? ''))
const libManifest = JSON.parse(readFileSync(path.join(lib, 'stickers.json'), 'utf8'))
check('refused paths never entered the manifest', !libManifest.some(record => String(record.file).includes('..')))

console.log('\n6) no captionFn means no tagging, and no crash')
const bare = createStickerLibrary({ dirs: [lib], log: quiet })
await bare.refresh()
check('a library without captionFn indexes but never tags', bare.stats().captionCalls === 0)
check('hand-written records are still searchable', bare.resolve('老朋友') !== null)
const bareTag = await bare.tag(path.join(lib, 'thumb-up.gif'))
check('tag() without captionFn reports the missing dependency', bareTag.ok === false && /no captionFn/.test(bareTag.reason ?? ''), JSON.stringify(bareTag))

writeFileSync(path.join(lib, 'big.png'), Buffer.alloc(4096, 7))
const capped = createStickerLibrary({ dirs: [lib], captionFn, log: quiet, maxBytes: 1024 })
const cappedStats = await capped.refresh()
check('an oversized image is skipped, not hashed into memory', !capped.entries().some(entry => entry.rel === 'big.png'))
check('the skip is counted for the operator', cappedStats.skipped >= 1, JSON.stringify(cappedStats))
check('hashFile reports the size in its error', (() => {
  try { hashFile(path.join(lib, 'big.png'), { maxBytes: 16 }); return false } catch (error) { return /4096 bytes/.test(error.message) && error.code === 'OVER_SIZE' }
})())

console.log('\n7) outbound.mjs reads the same manifest, under the same whitelist')
const outboundLibrary = loadStickers([lib])
const viaOutbound = parseRichReply('[sticker: thumbs up]', { library: outboundLibrary, mediaRoots: [lib] })
check('the extended manifest is still consumable by outbound.mjs', viaOutbound.segments[0]?.type === 'image' && viaOutbound.segments[0]?.data?.file === path.join(lib, 'thumb-up.gif'), JSON.stringify(viaOutbound))
check('the escaped sticker name is gone, so outbound cannot resolve it either', parseRichReply('[sticker: sneaky]', { library: outboundLibrary, mediaRoots: [lib] }).segments.length === 0)

console.log('\n8) vision: configured, local file, data uri')
const seen = []
const okJson = body => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body), arrayBuffer: async () => new Uint8Array() })
const fakeFetch = async (url, init = {}) => {
  seen.push({ url: String(url), method: init.method, headers: init.headers ?? {}, body: init.body })
  return okJson({ choices: [{ message: { content: '一只柴犬在草地上笑' } }], usage: { total_tokens: 9 } })
}
process.env.VISION_TEST_KEY = 'sk-VISIONSECRET-DoNotLog'
const vcfg = { baseURL: 'https://vision.example.com/v1', model: 'vlm-1', apiKeyEnv: 'VISION_TEST_KEY', mediaRoots: [lib] }
const described = await describeImage(vcfg, { file: path.join(lib, 'happy-dog.png') }, { log: quiet, fetchImpl: fakeFetch })
check('a description comes back', described.available === true && described.text === '一只柴犬在草地上笑', JSON.stringify(described))
check('one POST to chat/completions', seen.length === 1 && seen[0].method === 'POST' && seen[0].url.endsWith('/chat/completions'), JSON.stringify(seen[0]?.url))
check('the key travels in a header, never in the url', seen[0].headers.authorization === 'Bearer sk-VISIONSECRET-DoNotLog' && !seen[0].url.includes('sk-VISIONSECRET'), `${seen[0].url} | ${JSON.stringify(seen[0].headers)}`)
check('the request body carries no key', !String(seen[0].body).includes('sk-VISIONSECRET'))
const content = JSON.parse(seen[0].body).messages.at(-1).content
check('content is a multimodal array', Array.isArray(content) && content.some(block => block.type === 'text') && content.some(block => block.type === 'image_url'), JSON.stringify(content).slice(0, 160))
check('the local file became a data uri with the right mime', content.at(-1).image_url.url.startsWith('data:image/png;base64,'), content.at(-1).image_url.url.slice(0, 40))
check('the endpoint label is host + path only', described.endpoint === 'vision.example.com/v1', described.endpoint)

console.log('\n9) vision: refusals never touch the network')
const baseline = seen.length
const off = await describeImage({}, { file: path.join(lib, 'happy-dog.png') }, { log: quiet, fetchImpl: fakeFetch })
check('unconfigured vision says so', off.available === false && /no vision model configured/.test(off.reason), JSON.stringify(off))
const wrongPlace = await describeImage(vcfg, { file: path.join(outside, 'secret.png') }, { log: quiet, fetchImpl: fakeFetch })
check('a file outside mediaRoots is never read', wrongPlace.available === false && /outside the configured media roots/.test(wrongPlace.reason), JSON.stringify(wrongPlace))
const oversized = await describeImage({ ...vcfg, maxBytes: 8 }, { file: path.join(lib, 'happy-dog.png') }, { log: quiet, fetchImpl: fakeFetch })
check('an oversized file gets a locatable error', oversized.available === false && /happy-dog.png is 11 bytes, over the 8 byte cap/.test(oversized.reason), JSON.stringify(oversized))
const wrongType = await describeImage(vcfg, { file: path.join(lib, 'notes.txt') }, { log: quiet, fetchImpl: fakeFetch })
check('an unsupported extension is refused', wrongType.available === false && /unsupported image type/.test(wrongType.reason), JSON.stringify(wrongType))
const nothing = await describeImage(vcfg, {}, { log: quiet, fetchImpl: fakeFetch })
check('an empty target is refused', nothing.available === false && /nothing to describe/.test(nothing.reason))
const badScheme = await describeImage(vcfg, { url: 'file:///c:/windows/win.ini' }, { log: quiet, fetchImpl: fakeFetch })
check('a non-http image url is refused', badScheme.available === false && /must be http\(s\)/.test(badScheme.reason), JSON.stringify(badScheme))
const emptyRoots = await describeImage({ baseURL: 'https://vision.example.com/v1', model: 'vlm-1' }, { file: path.join(lib, 'happy-dog.png') }, { log: quiet, fetchImpl: fakeFetch })
check('no mediaRoots means no local file is ever uploaded', emptyRoots.available === false && /outside the configured media roots/.test(emptyRoots.reason), JSON.stringify(emptyRoots))
check('none of those refusals sent a request', seen.length === baseline, `${baseline} then ${seen.length}`)

console.log('\n10) vision: failures degrade, and signed urls stay out of the logs')
const failingFetch = async (url, init = {}) => {
  seen.push({ url: String(url), method: init.method, headers: init.headers ?? {}, body: init.body })
  return { ok: false, status: 500, headers: { get: () => 'application/json' }, json: async () => ({ error: { message: 'upstream blew up' } }), text: async () => '{"error":"upstream blew up"}', arrayBuffer: async () => new Uint8Array() }
}
const failed = await describeImage(vcfg, { file: path.join(lib, 'happy-dog.png') }, { log: quiet, fetchImpl: failingFetch })
check('an http error becomes { available: false }, not an exception', failed.available === false && /http 500/.test(failed.reason), JSON.stringify(failed))
const throwerFetch = async () => { throw new Error('socket hang up') }
const signed = await describeImage(
  { ...vcfg, baseURL: 'https://api.example.com/v1?sig=SIGSECRET-LEAK' },
  { url: 'https://cdn.example.com/photo.png?X-Amz-Signature=AMZSECRET-LEAK' },
  { log: quiet, fetchImpl: throwerFetch },
)
check('the result never echoes the signed url back', !JSON.stringify(signed).includes('AMZSECRET'))
check('the reason names host + path, not the query', signed.available === false && signed.reason.includes('api.example.com/v1') && !signed.reason.includes('SIGSECRET'), signed.reason)
check('the inbound signature never reaches the reason either', !signed.reason.includes('AMZSECRET'), signed.reason)
const timeout = await describeImage({ ...vcfg, timeoutMs: 10 }, { file: path.join(lib, 'happy-dog.png') }, {
  log: quiet,
  fetchImpl: (url, init = {}) => new Promise((resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })))
  }),
})
check('a timeout is reported, not retried, not thrown', timeout.available === false && /timed out after 10 ms/.test(timeout.reason), JSON.stringify(timeout))
check('endpointLabel strips a query', endpointLabel('https://h.example/v1/?token=abc') === 'h.example/v1', endpointLabel('https://h.example/v1/?token=abc'))
check('imageToDataUri honours the roots', imageToDataUri(path.join(lib, 'thumb-up.gif'), { roots: [lib] }).mime === 'image/gif')
check('captionForParts turns image parts into text', (await captionForParts(vcfg, [{ kind: 'image', file: path.join(lib, 'happy-dog.png') }], { log: quiet, fetchImpl: failingFetch, roots: [lib] })) === '')
check('captionForParts skips a sticker part too when vision is down', await captionForParts({}, [{ kind: 'sticker', file: path.join(lib, 'happy-dog.png') }], { log: quiet, fetchImpl: fakeFetch, roots: [lib] }) === '')

console.log('\n11) vision config resolution')
const merged = resolveVisionConfig({ vision: { model: 'vlm-2' }, mediaRoots: [lib] }, { baseURL: 'http://127.0.0.1:8080/v1', apiKey: 'chat-key' })
check('vision falls back to the chat endpoint', merged.baseURL === 'http://127.0.0.1:8080/v1' && merged.model === 'vlm-2', JSON.stringify(merged))
check('and reuses the chat key only when vision has none of its own', merged.apiKey === 'chat-key')
check('the default size cap is 8 MB', resolveVisionConfig({}).maxBytes === 8 * 1024 * 1024)
check('a configured vision key wins over the chat key', resolveVisionConfig({ vision: { baseURL: 'https://v1', model: 'm', apiKeyEnv: 'VISION_TEST_KEY' } }, { apiKey: 'chat-key' }).apiKeyEnv === 'VISION_TEST_KEY')
check('vision never falls back to the qq gateway url', resolveVisionConfig({ onebotUrl: 'http://127.0.0.1:3000' }).baseURL === '')

rmSync(tmp, { recursive: true, force: true })
delete process.env.VISION_TEST_KEY
console.log(`\n${failures.length === 0 ? 'ALL CHECKS PASSED' : `${failures.length} CHECK(S) FAILED`}`)
for (const failure of failures) console.log(' - ' + failure)
process.exit(failures.length === 0 ? 0 : 1)
