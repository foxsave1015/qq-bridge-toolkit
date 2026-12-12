// Shared check for a skill-provider bundle: discovery, loading, and malformed-skill handling.
// Usage: node provider_test.mjs <bundle-dir>
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const bundle = process.argv[2]
if (!bundle) throw new Error('pass a bundle directory')

const real = await import(pathToFileURL(bundle + '/index.js').href)
const warnings = []
const providers = []
real.apply({
  logger: { warn: message => warnings.push(message) },
  skills: { registerProvider: factory => providers.push(factory({ invalidate: () => {} })) },
}, {})

const [provider] = providers
console.log('provider:', provider.name)
const list = await provider.list({ cwd: process.cwd(), signal: undefined })
console.log('complete:', list.complete, '| candidates:', list.candidates.length)
for (const candidate of list.candidates) {
  console.log('-', candidate.name, '| rank', candidate.rank, '| source', candidate.source,
    '| modelInvocable', candidate.invocation.modelInvocable)
  console.log('  desc:', candidate.description.slice(0, 70) + '...')
  console.log('  base:', candidate.resourceBase.path)
  const definition = await provider.get(candidate, {})
  const leaked = definition.content.trimStart().startsWith('---')
  console.log('  loaded chars:', definition.content.length, '| frontmatter stripped:', !leaked)
  if (definition.name !== candidate.name) throw new Error('name mismatch on load')
  if (leaked) throw new Error('frontmatter leaked into the body')
}

// Defect handling through a copy with broken assets.
const broken = bundle.replace(/\/$/, '') + '-probe'
rmSync(broken, { recursive: true, force: true })
mkdirSync(broken + '/assets/good-skill', { recursive: true })
mkdirSync(broken + '/assets/no-frontmatter', { recursive: true })
mkdirSync(broken + '/assets/Bad_Name', { recursive: true })
mkdirSync(broken + '/assets/mismatch', { recursive: true })
writeFileSync(broken + '/package.json', '{ "type": "module" }')
const { readFileSync } = await import('node:fs')
writeFileSync(broken + '/index.js', readFileSync(bundle + '/index.js', 'utf8'))
writeFileSync(broken + '/assets/good-skill/SKILL.md', '---\nname: good-skill\ndescription: >-\n  A folded\n  description.\nwhenToUse: "quoted: colon"\n---\n\nBody.\n')
writeFileSync(broken + '/assets/no-frontmatter/SKILL.md', '# no frontmatter\n')
writeFileSync(broken + '/assets/Bad_Name/SKILL.md', '---\nname: Bad_Name\ndescription: x\n---\n')
writeFileSync(broken + '/assets/mismatch/SKILL.md', '---\nname: other-name\ndescription: x\n---\n')

const probe = await import(pathToFileURL(broken + '/index.js').href)
const probeProviders = []
probe.apply({ logger: { warn: message => warnings.push(message) },
  skills: { registerProvider: factory => probeProviders.push(factory({ invalidate: () => {} })) } })
const probeList = await probeProviders[0].list({})
console.log('defect probe -> complete:', probeList.complete,
  '| accepted:', probeList.candidates.map(item => item.name).join(', '))
const good = probeList.candidates.find(item => item.name === 'good-skill')
console.log('folded description:', JSON.stringify(good.description), '| whenToUse:', JSON.stringify(good.whenToUse))
if (good.description !== 'A folded description.') throw new Error('folded block scalar parsed wrong')
rmSync(broken, { recursive: true, force: true })

console.log('warnings:', warnings.length)
for (const warning of warnings) console.log(' -', warning.slice(0, 130))
