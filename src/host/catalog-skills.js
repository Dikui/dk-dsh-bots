// Built-in skills: original DS Bot practices that can be attached directly to any Bot.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), 'skills', 'catalog')
export const CATALOG_SKILLS = ['prove-it-works', 'verification-skill', 'bug-fix-goal', 'test-first', 'blast-radius', 'sharpen-ask']
export const LEGACY_CATALOG_PACK = 'verified-work'

const parse = (name) => {
  const text = readFileSync(join(ROOT, name, 'SKILL.md'), 'utf8')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  if (!match) throw new Error(`Catalog skill ${name} has no frontmatter.`)
  const fields = Object.fromEntries(match[1].split(/\r?\n/).map(line => /^([a-z]+):\s*(.*)$/.exec(line)).filter(Boolean).map(([, key, value]) => [key, value.trim()]))
  if (fields.name !== name || !fields.description) throw new Error(`Catalog skill ${name} needs a matching name and a description.`)
  return { name, kind: 'skill', description: fields.description, content: match[2].trim() }
}

const fixed = item => Object.freeze({ ...item, builtin: true, createdBy: null, createdAt: 0, updatedAt: 0 })

export const BUILTIN_CAPABILITIES = Object.freeze(Object.fromEntries(
  CATALOG_SKILLS.map(name => fixed(parse(name))).map(item => [item.name, item]),
))
