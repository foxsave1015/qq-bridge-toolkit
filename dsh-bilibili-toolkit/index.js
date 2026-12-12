/**
 * Bilibili toolkit: ships read-only Bilibili skills and their client scripts to agent sessions.
 *
 * The plugin registers one in-package skill provider. Skill bodies live in `assets/<name>/SKILL.md`
 * next to the `scripts/` a skill tells the model to run, so a session resolves both from the
 * `Base directory for this skill` line the loader prints.
 */

import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Registry this provider registers on. */
export const inject = ['skills']

/** Cordis plugin identity. */
export const name = 'bilibili-toolkit'

/** Standard precedence rank for packaged skill providers (matches the Harness `BUNDLED_SKILL_RANK`). */
const BUNDLED_SKILL_RANK = 600

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u

/** One skill as parsed from disk: routing metadata plus the instruction body. */
function parseSkill(raw, path) {
  const fence = FRONTMATTER.exec(raw)
  if (fence?.[1] === undefined) throw new Error(`bilibili-toolkit: ${path} has no YAML frontmatter`)
  const fields = parseFields(fence[1])
  const description = typeof fields.description === 'string' ? fields.description.trim() : ''
  if (description.length === 0) throw new Error(`bilibili-toolkit: ${path} has no description`)
  const skillName = typeof fields.name === 'string' ? fields.name.trim() : ''
  if (!SKILL_NAME.test(skillName)) throw new Error(`bilibili-toolkit: ${path} has an invalid skill name`)
  const whenToUse = typeof fields.whenToUse === 'string' ? fields.whenToUse.trim() : undefined
  return { skillName, description, whenToUse, content: raw.slice(fence[0].length).trim() }
}

/**
 * Read the flat `key: value` frontmatter these skills use.
 * Supports quoted scalars, folded (`>`, `>-`) and literal (`|`) blocks, and bare scalars; nested
 * mappings are ignored because the skill catalog only routes on name, description, and whenToUse.
 */
function parseFields(block) {
  const fields = {}
  const lines = block.replace(/\r\n?/g, '\n').split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^([A-Za-z][A-Za-z0-9_-]*):(.*)$/.exec(lines[index])
    if (match === null) continue
    const key = match[1]
    let value = match[2].trim()
    if (value === '' || /^[>|][-+]?\d*$/.test(value)) {
      // Block scalar: gather the indented continuation and fold or keep it.
      const collected = []
      let longest = 0
      while (index + 1 < lines.length) {
        const next = lines[index + 1]
        if (next.trim() === '') { collected.push(''); index += 1; continue }
        const indent = /^ +/.exec(next)?.[0].length ?? 0
        if (indent === 0) break
        longest = Math.max(longest, indent)
        collected.push(next)
        index += 1
      }
      const stripped = collected.map(line => line.slice(Math.min(longest, line.length)))
      value = /^[>]/.test(value) ? stripped.join(' ').replace(/\s+/g, ' ').trim() : stripped.join('\n').trim()
    } else if (value !== '- ') {
      // Sequence values are not part of the routing vocabulary.
      if (/^-/.test(value)) continue
      if (/^["']/.test(value)) {
        const quote = value[0]
        const end = value.lastIndexOf(quote)
        value = end > 0 ? value.slice(1, end) : value.slice(1)
        value = value.replace(/\\(["'\\])/gu, '$1')
      } else {
        const comment = / #/u.exec(value)
        if (comment !== null) value = value.slice(0, comment.index)
        value = value.trim()
      }
    }
    fields[key] = value
  }
  return fields
}

/**
 * Whether a read failure stays until the files change. A missing path and a rejected skill
 * definition both persist, so the registry may cache a catalog without them; any other I/O error,
 * such as a lock or a transient permission problem, leaves the observation incomplete so the next
 * lookup retries.
 */
function persistentFailure(error) {
  const code = error?.code
  if (code === undefined) return true
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * Register the toolkit's skills, read from `assets/` next to this module.
 * A missing or malformed skill is skipped with one warning per distinct failure; a transient read
 * error leaves the catalog incomplete so the registry retries the lookup.
 * @param ctx - Context carrying the skill registry.
 */
export function apply(ctx) {
  const assetRoot = join(dirname(fileURLToPath(import.meta.url)), 'assets')
  const reported = new Map()

  function warn(label, error, subject = 'skill') {
    const failure = String(error)
    if (reported.get(label) !== failure) {
      reported.set(label, failure)
      ctx.logger?.warn?.(`bilibili-toolkit: ${subject} "${label}" is unavailable: ${failure}`)
    }
  }

  async function readSkillFile(directory, signal) {
    const path = join(directory, 'SKILL.md')
    const raw = await readFile(path, { encoding: 'utf8', signal })
    return { path, skill: parseSkill(raw, path) }
  }

  ctx.skills.registerProvider(control => ({
    name: 'dsh-bilibili-toolkit',
    async list(options) {
      let entries
      try {
        entries = await readdir(assetRoot, { withFileTypes: true })
      } catch (error) {
        warn(assetRoot, error, 'asset root')
        return { candidates: [], complete: persistentFailure(error) }
      }
      const candidates = []
      let complete = true
      for (const entry of entries) {
        if (entry.isDirectory() !== true) continue
        const directory = join(assetRoot, entry.name)
        try {
          const { path, skill } = await readSkillFile(directory, options.signal)
          if (skill.skillName !== entry.name) {
            warn(entry.name, new Error(`bilibili-toolkit: ${path} name "${skill.skillName}" does not match its directory`))
            continue
          }
          candidates.push({
            name: skill.skillName,
            description: skill.description,
            ...(skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse }),
            path,
            invocation: { modelInvocable: true, userInvocable: true },
            provider: 'dsh-bilibili-toolkit',
            source: 'bundled',
            rank: BUNDLED_SKILL_RANK,
            resourceBase: { kind: 'directory', path: directory.split(sep).join('/') },
            locator: directory,
          })
        } catch (error) {
          if (options.signal?.aborted === true) throw error
          warn(entry.name, error)
          if (persistentFailure(error) !== true) complete = false
        }
      }
      return { candidates, complete }
    },
    async get(candidate, options) {
      const directory = typeof candidate.locator === 'string' ? candidate.locator : join(assetRoot, candidate.name)
      try {
        const { skill } = await readSkillFile(directory, options.signal)
        return {
          name: candidate.name,
          description: skill.description,
          ...(skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse }),
          path: join(directory, 'SKILL.md'),
          invocation: candidate.invocation,
          source: candidate.source,
          provider: candidate.provider,
          resourceBase: candidate.resourceBase,
          content: skill.content,
        }
      } catch (error) {
        if (persistentFailure(error) !== true) throw error
        control.invalidate()
        return undefined
      }
    },
  }))
}

