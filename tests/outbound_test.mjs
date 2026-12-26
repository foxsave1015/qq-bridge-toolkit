// Offline unit tests for the outbound segment parser. No network, no model: this is what CI runs to
// prove that a steered model cannot make the account upload files outside the media roots.
//
//   node tests/outbound_test.mjs
import { loadStickers, parseRichReply, formatCapabilityNote, stickerNames, summarizeInbound } from '../qq-bot/outbound.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const failures = []
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else { failures.push(label); console.log(`  FAIL ${label} ${detail}`) }
}

const tmp = mkdtempSync(path.join(os.tmpdir(), 'outbound-'))
const media = path.join(tmp, 'media')
const stickers = path.join(tmp, 'stickers')
mkdirSync(media, { recursive: true })
mkdirSync(stickers, { recursive: true })
writeFileSync(path.join(stickers, 'ok.png'), 'x')
writeFileSync(path.join(stickers, 'thumbs-up.gif'), 'x')
writeFileSync(path.join(stickers, 'stickers.json'), JSON.stringify([{ file: 'ok.png', name: 'ok', tags: ['yes'] }]))
writeFileSync(path.join(media, 'photo.jpg'), 'x')
const library = loadStickers([stickers])

console.log('1) plain text')
const plain = parseRichReply('just words', { library, mediaRoots: [media] })
check('one text segment', plain.segments.length === 1 && plain.segments[0].type === 'text', JSON.stringify(plain.segments))
check('text preserved', plain.segments[0].data.text === 'just words')
check('no reply flag', plain.flags.reply === false)

console.log('\n2) sticker lookup')
const st = parseRichReply('收下 [sticker: ok]', { library, mediaRoots: [media] })
check('two segments (text, image)', st.segments.length === 2 && st.segments[1].type === 'image', JSON.stringify(st.segments))
check('sticker resolves inside the library', st.segments[1]?.data.file === path.join(stickers, 'ok.png'), st.segments[1]?.data.file)
check('file name is not guessed from the stem alone', stickerNames(library).includes('thumbs-up'))

console.log('\n3) local image paths are confined to mediaRoots')
const inside = parseRichReply('[image: ' + path.join(media, 'photo.jpg') + ']', { library, mediaRoots: [media] })
check('allowed inside a root', inside.segments.length === 1 && inside.segments[0].data.file === path.join(media, 'photo.jpg'), JSON.stringify(inside.segments))
const outside = parseRichReply('[image: C:\\Windows\\system32\\config\\SAM]', { library, mediaRoots: [media] })
check('rejected outside a root', outside.segments.length === 0 && outside.rejected.some(r => r.includes('outside mediaRoots')), JSON.stringify(outside))
const traversal = parseRichReply('[image: ' + path.join(media, '..', '..', '..', 'windows', 'win.ini') + ']', { library, mediaRoots: [media] })
check('path traversal rejected after resolve', traversal.segments.length === 0 && traversal.rejected.length === 1, JSON.stringify(traversal))
const empty = parseRichReply('[image:]', { library, mediaRoots: [media] })
check('empty argument rejected', empty.rejected.length === 1, JSON.stringify(empty))

console.log('\n4) urls')
const url = parseRichReply('[image: https://example.com/a.png]', { library, mediaRoots: [] })
check('url segment accepted', url.segments[0]?.type === 'image' && url.segments[0]?.data.url === 'https://example.com/a.png', JSON.stringify(url.segments))
const urlOff = parseRichReply('[image: https://example.com/a.png]', { library, mediaRoots: [], allowUrls: false })
check('url refused when allowImageUrls is false', urlOff.segments.length === 0 && urlOff.rejected.includes('image:url-disabled'), JSON.stringify(urlOff))
check('non-http scheme refused', parseRichReply('[image: file:///c:/x]', { library, mediaRoots: [] }).segments.length === 0)

console.log('\n5) faces and mentions')
check('face id parsed', parseRichReply('[face: 178]', { library }).segments[0]?.data?.id === 178)
check('face garbage rejected', parseRichReply('[face: one]', { library }).rejected.length === 1)
check('at all', parseRichReply('[at: all]', { library }).segments[0]?.data?.qq === 'all')
check('at number', parseRichReply('[at: 123456]', { library }).segments[0]?.data?.qq === '123456')
check('at short number rejected', parseRichReply('[at: 12]', { library }).rejected.length === 1)

console.log('\n6) reply is a flag, not a segment (the caller knows the message id)')
const rp = parseRichReply('[reply] 收到', { library })
check('flag set', rp.flags.reply === true)
check('no synthetic reply segment', rp.segments.every(s => s.type === 'text'), JSON.stringify(rp.segments))
check('directive text removed', rp.segments[0].data.text === '收到', JSON.stringify(rp.segments))

console.log('\n7) ordering and unknown directives stay harmless')
const mixed = parseRichReply('a [face: 1] b [sticker: nope] c', { library })
check('order preserved', mixed.segments.map(s => s.type).join(',') === 'text,face,text,text', mixed.segments.map(s => s.type + ':' + (s.data.text ?? s.data.id)).join(' | '))
check('unknown sticker rejected', mixed.rejected.includes('sticker:nope'), JSON.stringify(mixed.rejected))

console.log('\n8) capability note tells the model what it may emit')
const note = formatCapabilityNote({ library, allowUrls: true, mediaRoots: [media] })
check('lists sticker names', note.includes('ok') && note.includes('thumbs-up'), note)
check('mentions reply and image', /\[reply\]/.test(note) && /\[image:/.test(note))
// Both directives used to be promised unconditionally. On satori (quote:false) and telegram
// (builtInFaces:false) fitToCapabilities would refuse them, so the note told the model to emit something
// the platform would drop - the same dishonesty the face bug showed, one layer up.
const noFaces = formatCapabilityNote({ library, allowUrls: false, mediaRoots: [], faces: false })
const withFaces = formatCapabilityNote({ library, allowUrls: false, mediaRoots: [], faces: true })
check('face is offered only when the platform carries it',
  !noFaces.includes('[face:') && withFaces.includes('[face:'), JSON.stringify({ noFaces, withFaces }))
const noQuotes = formatCapabilityNote({ library, allowUrls: false, mediaRoots: [], quotes: false })
check('reply is offered only when the adapter declares quote',
  !noQuotes.includes('[reply]') && formatCapabilityNote({ library, allowUrls: false, mediaRoots: [], quotes: true }).includes('[reply]'), noQuotes)
check('media lines follow mediaRoots and allowUrls',
  !noFaces.includes('[image:') && formatCapabilityNote({ library, allowUrls: true, mediaRoots: [] }).includes('[image: <http(s) url>')
  && formatCapabilityNote({ library, allowUrls: false, mediaRoots: [media] }).includes('[image: <file>]'), noFaces)

console.log('\n9) voice / video / file segments (standard OneBot 11 fields)')
const voice = parseRichReply('[voice: ' + path.join(media, 'in.jpg') + ']', { library, mediaRoots: [media] })
check('voice becomes a record segment with file', voice.segments[0]?.type === 'record' && voice.segments[0]?.data?.file === path.join(media, 'in.jpg'), JSON.stringify(voice.segments))
const video = parseRichReply('[video: https://example.com/v.mp4]', { library, mediaRoots: [] })
check('video url accepted', video.segments[0]?.type === 'video' && video.segments[0]?.data?.url === 'https://example.com/v.mp4', JSON.stringify(video.segments))
const file = parseRichReply('[file: ' + path.join(media, 'in.jpg') + ']', { library, mediaRoots: [media] })
check('file segment carries name too', file.segments[0]?.type === 'file' && file.segments[0]?.data?.name === 'in.jpg', JSON.stringify(file.segments))
check('file outside roots still refused', parseRichReply('[file: C:\\Users\\x\\secret.txt]', { library, mediaRoots: [media] }).segments.length === 0)

console.log('\n10) inbound media is described, not dropped')
check('text passthrough', summarizeInbound([{ type: 'text', data: { text: 'hi' } }]) === 'hi')
check('image described', /image/.test(summarizeInbound([{ type: 'image', data: { file: 'x' } }])), summarizeInbound([{ type: 'image', data: {} }]))
check('image description admits it is not read', /does not read image content/.test(summarizeInbound([{ type: 'image', data: {} }])))
check('voice described', /voice/.test(summarizeInbound([{ type: 'record', data: {} }])))
check('file name surfaced', summarizeInbound([{ type: 'file', data: { name: 'report.pdf' } }]).includes('report.pdf'))
check('mixed text and image kept in order', summarizeInbound([{ type: 'image', data: {} }, { type: 'text', data: { text: '看这个' } }]).includes('看这个'))
check('empty array yields empty string', summarizeInbound([]) === '')

rmSync(tmp, { recursive: true, force: true })
console.log(`\n${failures.length === 0 ? 'ALL CHECKS PASSED' : `${failures.length} CHECK(S) FAILED`}`)
for (const failure of failures) console.log(' - ' + failure)
process.exit(failures.length === 0 ? 0 : 1)
