// OneBot 11 adapter contract: the segment vocabulary it claims, and what it does with what it cannot carry.
//
//   node tests/onebot11_test.mjs
//
// This suite exists because the face path was broken end over end without a single assertion catching it:
// outbound.mjs parsed `[face: 178]`, the capability note promised the directive to the model, and
// toSegments() had no case for it, so `default: break` dropped the segment into silence. Mapping and
// refusal are both asserted here, by name.
import { toSegments, ONEBOT_CAPABILITIES } from '../qq-bot/adapters/onebot11.mjs'

const failures = []
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else { failures.push(label); console.log(`  FAIL ${label} ${detail}`) }
}

console.log('1) declared capabilities')
check('builtInFaces is claimed', ONEBOT_CAPABILITIES.builtInFaces === true)
check('local media is claimed', ONEBOT_CAPABILITIES.mediaLocal === true)
check('editMessage is not claimed (no such action on this gateway)', ONEBOT_CAPABILITIES.editMessage === false)

console.log('\n2) every part kind the core speaks has a mapping')
const cases = [
  ['text', { kind: 'text', text: '你好' }, { type: 'text', data: { text: '你好' } }],
  ['quote', { kind: 'quote', id: '4321' }, { type: 'reply', data: { id: '4321' } }],
  ['mention', { kind: 'mention', id: '111' }, { type: 'at', data: { qq: '111' } }],
  ['face', { kind: 'face', id: 178 }, { type: 'face', data: { id: 178 } }],
  ['sticker', { kind: 'sticker', file: 'C:/x/ok.png' }, { type: 'image', data: { file: 'C:/x/ok.png' } }],
  ['image url', { kind: 'image', url: 'https://example.com/a.png' }, { type: 'image', data: { url: 'https://example.com/a.png' } }],
  ['voice', { kind: 'voice', file: 'C:/x/v.wav' }, { type: 'record', data: { file: 'C:/x/v.wav' } }],
  ['video', { kind: 'video', url: 'https://example.com/v.mp4' }, { type: 'video', data: { url: 'https://example.com/v.mp4' } }],
  ['file', { kind: 'file', file: 'C:/x/r.pdf' }, { type: 'file', data: { file: 'C:/x/r.pdf', name: 'r.pdf' } }],
]
for (const [label, part, expected] of cases) {
  const out = toSegments([part])
  check(`${label} maps to the gateway segment`, JSON.stringify(out[0]) === JSON.stringify(expected), JSON.stringify(out))
}

console.log('\n3) a face id is a real number or nothing goes out')
for (const bad of [undefined, null, NaN, -1, 1.5, '178', {}]) {
  const refused = []
  const out = toSegments([{ kind: 'face', id: bad }], { onRefused: e => refused.push(String(e.message)) })
  check(`face id ${JSON.stringify(bad) ?? String(bad)} is refused, not sent`,
    out.length === 0 && refused.some(m => m.includes('face id')), JSON.stringify({ out, refused }))
}

console.log('\n4) the rest of the vocabulary refuses loudly instead of default: break')
const refused = []
const dropped = toSegments([{ kind: 'json_card', url: 'https://example.com/x' }, { kind: 'face', id: 12 }],
  { onRefused: e => refused.push(String(e.message)) })
check('an unmapped kind is reported', refused.some(m => m.includes('json_card')), JSON.stringify(refused))
check('reporting it does not lose the valid neighbour', dropped.length === 1 && dropped[0].type === 'face', JSON.stringify(dropped))
check('a refusal is silent only when the caller asks for silence',
  toSegments([{ kind: 'json_card' }]).length === 0)

console.log(`\n${failures.length === 0 ? 'ALL CHECKS PASSED' : `${failures.length} CHECK(S) FAILED`}`)
for (const failure of failures) console.log(' - ' + failure)
process.exit(failures.length === 0 ? 0 : 1)
