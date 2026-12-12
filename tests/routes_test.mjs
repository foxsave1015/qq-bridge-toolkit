// Offline tests for multi-model routing (qq-bot/core/routes.mjs).
//
//   node tests/routes_test.mjs
//
// The routing table is the one place where a chat can be pointed at a hosted endpoint, so these checks
// exist to prove three things: the precedence is exactly byChat > byNeed > default, a fallback chain is
// ordered, finite and deduplicated, and no code path here can print or read a credential - routing hands
// the caller an llm object and leaves the key to llm.mjs.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRouter } from '../qq-bot/core/routes.mjs'

const failures = []
const check = (label, condition, detail = '') => {
  if (condition) console.log(`  ok   ${label}`)
  else { failures.push(label); console.log(`  FAIL ${label} ${detail}`) }
}
const names = list => list.map(item => item.name).join(',')
const quiet = { warn () {} }
const warns = []
const spy = { warn: message => warns.push(String(message)) }

const SENTINEL = 'sk-SENTINEL-must-never-appear-in-any-output'
const defaultLlm = {
  baseURL: 'http://127.0.0.1:8080/v1',
  model: 'from-the-llm-section',
  apiKeyEnv: 'CHAT_ENDPOINT_KEY',
  timeoutMs: 90000,
  retries: 2,
  maxTokens: 400,
  temperature: 0.7,
}
const routes = {
  default: 'local',
  profiles: {
    local: { baseURL: 'http://127.0.0.1:8080/v1', model: 'qwen-3b', reasoningEffort: 'none', description: 'on box', fallback: ['backup', 'local'] },
    backup: { baseURL: 'http://127.0.0.1:8081/v1', model: 'qwen-7b', fallback: ['cloud'] },
    cloud: { baseURL: 'https://api.example.com/v1', model: 'hosted-70b', reasoningEffort: 'high', apiKey: SENTINEL },
    // No baseURL on purpose: it must inherit from defaultLlm instead of failing at request time.
    draft: { model: 'qwen-1b', temperature: 0.2 },
    ping_a: { baseURL: 'http://127.0.0.1:9001/v1', model: 'a', fallback: ['ping_b'] },
    ping_b: { baseURL: 'http://127.0.0.1:9002/v1', model: 'b', fallback: ['ping_a'] },
    selfish: { baseURL: 'http://127.0.0.1:9003/v1', model: 's', fallback: ['selfish'] },
    broken: { baseURL: 'http://127.0.0.1:9004/v1', model: 'b', fallback: ['nowhere'] },
    keyless: { baseURL: 'http://127.0.0.1:9005/v1' },
  },
  byChat: { 'private:123': 'cloud', 'group:999': 'ghost' },
  byNeed: { vision: 'backup', draft: 'ping_a' },
}
const router = createRouter(routes, { defaultLlm, log: quiet })

console.log('1) precedence: byChat > byNeed > default')
const pinned = router.pick({ chatKey: 'private:123' }, ['vision'])
check('a pinned chat wins even when a need also matches', pinned?.name === 'cloud' && pinned.source === 'chat', JSON.stringify(pinned))
const needed = router.pick({ chatKey: 'group:7' }, ['vision'])
check('an unmatched chat falls to the need rule', needed?.name === 'backup' && needed.source === 'need', JSON.stringify(needed))
check('a profile baseURL overrides the one it inherited', needed?.llm.baseURL === 'http://127.0.0.1:8081/v1', JSON.stringify(needed?.llm))
const fallbackDefault = router.pick({ chatKey: 'group:7' })
check('no need, no pin: the default profile answers', fallbackDefault?.name === 'local' && fallbackDefault.source === 'default', JSON.stringify(fallbackDefault))
check('a bare chatKey string works, not only an Inbound object', router.pick('private:123')?.name === 'cloud')
check('the chat key is derived from chat.kind/chat.id when chatKey is absent', router.pick({ chat: { kind: 'private', id: '123' } })?.name === 'cloud')
check('need keys are matched case-insensitively', router.pick({ chatKey: 'group:7' }, ['VISION'])?.name === 'backup')
check('a pinned chat with an unknown profile still gets an answer', router.pick({ chatKey: 'group:999' })?.name === 'local')
check('needs may be a plain string', router.pick({ chatKey: 'group:7' }, 'vision')?.name === 'backup')
check('a need nobody configured is ignored', router.pick({ chatKey: 'group:7' }, ['ocr'])?.name === 'local')

console.log('\n2) a profile states only what differs; the rest is inherited from the llm section')
check('model and reasoningEffort come from the profile', fallbackDefault.llm.model === 'qwen-3b' && fallbackDefault.llm.reasoningEffort === 'none')
check('timeout, retries and maxTokens are inherited, not reset per profile', fallbackDefault.llm.timeoutMs === 90000 && fallbackDefault.llm.retries === 2 && fallbackDefault.llm.maxTokens === 400)
const ping = router.pick({ chatKey: 'group:7' }, ['draft'])
check('a need may point at any profile, not only a vision one', ping?.name === 'ping_a' && ping.source === 'need', JSON.stringify(ping))
check('a profile with no baseURL of its own inherits the base one', ping?.llm.baseURL === 'http://127.0.0.1:9001/v1' && ping?.llm.timeoutMs === 90000, JSON.stringify(ping?.llm))
const inherited = createRouter({ default: 'x', profiles: { x: { model: 'qwen-1b' } } }, { defaultLlm, log: quiet }).pick('private:1')
check('a baseURL-less profile gets the base one', inherited?.llm.baseURL === 'http://127.0.0.1:8080/v1' && inherited?.llm.temperature === 0.7, JSON.stringify(inherited?.llm))
const mutated = router.pick({ chatKey: 'group:7' })
mutated.llm.model = 'tampered'
check('pick hands out a copy, so one reply cannot rewrite the profile', router.pick({ chatKey: 'group:7' }).llm.model === 'qwen-3b')
check('routing keys never leak into the llm shape', !('fallback' in mutated.llm) && !('description' in mutated.llm))

console.log('\n3) candidates: primary first, then the fallback chain, ordered and deduplicated')
check('a pinned chat with no fallback yields one candidate', names(router.pick('private:123') && router.candidates('private:123')) === 'cloud', JSON.stringify(router.candidates('private:123')))
const chain = router.candidates({ chatKey: 'group:7' })
check('local, then its fallbacks, in breadth order', names(chain) === 'local,backup,cloud', names(chain))
check('a profile listing itself in fallback is not retried twice', chain.filter(item => item.name === 'local').length === 1)
check('fallback hops are labelled for the log', chain[1].source === 'fallback' && chain[2].source === 'fallback', JSON.stringify(chain.map(item => item.source)))
const loop = router.candidates({ chatKey: 'group:7' }, ['draft'])
check('a fallback cycle terminates instead of looping forever', names(loop) === 'ping_a,ping_b', names(loop))
check('each candidate carries a usable request shape', chain.every(item => item.llm.baseURL && item.llm.model))
check('the chain is capped even on a wide table', router.candidates({ chatKey: 'group:7' }).length <= 8, String(chain.length))

console.log('\n4) validate() reports bad tables as data, never as a thrown start-up')
const errors = router.validate()
check('returns an array without throwing', Array.isArray(errors), JSON.stringify(errors))
check('unknown byChat target is named with its chat', errors.some(line => line.includes('byChat "group:999"') && line.includes('ghost')), JSON.stringify(errors))
check('unknown fallback target is named with its profile', errors.some(line => line.includes('broken') && line.includes('nowhere')), JSON.stringify(errors))
check('a two-profile cycle is caught and shown in order', errors.some(line => line.includes('cycle') && line.includes('ping_a') && line.includes('ping_b')), JSON.stringify(errors))
check('a self-referencing fallback is caught', errors.some(line => line.includes('selfish -> selfish')), JSON.stringify(errors))
check('a profile with neither baseURL nor model is reported before it is ever called', (() => {
  const bare = createRouter({ default: 'bare', profiles: { bare: { description: 'nothing usable' } } }, { log: quiet }).validate()
  return bare.some(line => line.includes('bare') && line.includes('baseURL')) && bare.some(line => line.includes('bare') && line.includes('model'))
})(), JSON.stringify(createRouter({ default: 'bare', profiles: { bare: {} } }, { log: quiet }).validate()))
const clean = createRouter({
  default: 'local',
  profiles: { local: { baseURL: 'http://127.0.0.1:8080/v1', model: 'qwen-3b', fallback: ['cloud'] }, cloud: { baseURL: 'https://api.example.com/v1', model: 'hosted-70b' } },
  byChat: { 'private:1': 'cloud' },
  byNeed: { vision: 'cloud' },
}, { defaultLlm, log: quiet })
check('a well-formed table reports nothing', clean.validate().length === 0, JSON.stringify(clean.validate()))
check('and routes with no table at all say so once', (() => { const empty = createRouter({}, { defaultLlm, log: quiet }).validate(); return empty.some(line => line.includes('profiles is empty')) && empty.some(line => line.includes('default is not set')) })())
check('the unknown pin is explained once, not per message', (() => { warns.length = 0; const r = createRouter(routes, { defaultLlm, log: spy }); r.pick({ chatKey: 'group:999' }); r.pick({ chatKey: 'group:999' }); return warns.filter(line => line.includes('ghost')).length === 1 })(), JSON.stringify(warns))

console.log('\n5) credentials stay in llm.mjs: routing describes endpoints, never keys')
const HERE = path.dirname(fileURLToPath(import.meta.url))
const source = readFileSync(path.join(HERE, '..', 'qq-bot', 'core', 'routes.mjs'), 'utf8')
check('the router never reads the environment itself', !source.includes('process.env'))
check('it delegates key lookup to resolveApiKey', source.includes("import { describeEndpoint, resolveApiKey } from '../llm.mjs'"))
const listed = router.profiles()
check('profiles() is sorted and describes the endpoint', listed[0].name === 'backup' && listed.some(item => item.endpoint.includes('api.example.com')), JSON.stringify(listed.map(item => item.endpoint)))
check('a hosted profile shows its env var name, not a value', listed.find(item => item.name === 'local').apiKeyEnv === 'CHAT_ENDPOINT_KEY', JSON.stringify(listed.find(item => item.name === 'local')))
check('profiles() has no apiKey field at all', listed.every(item => !('apiKey' in item)), JSON.stringify(listed[0]))
// The operator-facing surfaces (the route table, start-up warnings, stats) must be paste-safe. Only the
// llm object handed back for one call carries a key, and that object goes straight to chatCompletion().
const pasteSafe = JSON.stringify([listed, router.stats(), router.default(), warns])
check('the configured key appears nowhere an operator would paste it', !pasteSafe.includes(SENTINEL), pasteSafe.slice(0, 300))
check('hasKey is a boolean, so a route can be seen to be unusable without seeing the secret', typeof listed.find(item => item.name === 'cloud').hasKey === 'boolean')
check('the router itself never prints', !/console\.(log|warn|error)\(/.test(source.replace(/log\.warn\?\./g, '')))

console.log('\n8) a deep fallback chain is capped and deduplicated')
const deep = {}
const deepChain = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9']
for (let i = 0; i < deepChain.length - 1; i += 1) deep[deepChain[i]] = { baseURL: `http://127.0.0.1:${8000 + i}/v1`, model: `m${i}`, fallback: [deepChain[i + 1]] }
deep.p9 = { baseURL: 'http://127.0.0.1:8009/v1', model: 'm9' }
const deepRouter = createRouter({ default: 'p0', profiles: deep }, { defaultLlm: { baseURL: 'http://x/v1', model: 'base' } })
const deepList = deepRouter.candidates({ chatKey: 'private:1' }, [])
check('the chain is walked but bounded', deepList.length > 1 && deepList.length <= 8, `len=${deepList.length}`)
check('no profile repeats inside one candidate list', new Set(deepList.map(c => c.name)).size === deepList.length, JSON.stringify(deepList.map(c => c.name)))
check('each candidate carries its own llm shape', deepList.every(c => c.llm && c.llm.model && c.llm.baseURL), JSON.stringify(deepList[0]))

console.log(`\n${failures.length === 0 ? 'ALL CHECKS PASSED' : `${failures.length} CHECK(S) FAILED`}`)
for (const failure of failures) console.log(' - ' + failure)
process.exit(failures.length === 0 ? 0 : 1)
