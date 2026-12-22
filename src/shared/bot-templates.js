// Shared Bot template schema, starter definitions, and naming helpers.
// Kept dependency-free so both host and client can import it directly.

export const TEMPLATE_NAME_MAX = 40
export const TEMPLATE_ROLE_MAX = 24
export const TEMPLATE_INSTRUCTIONS_MAX = 8000
export const TEMPLATE_MAX_COUNT = 100

export const STARTER_BOT_TEMPLATES = Object.freeze([
  Object.freeze({
    id: 'asset-manager',
    name: 'Asset manager',
    role: 'Asset manager',
    instructions: 'Organize, catalog, and curate reusable assets, knowledge, references, and deliverables. Keep naming, structure, and indexes clean so the team can find and reuse assets quickly.',
    seed: true,
  }),
  Object.freeze({
    id: 'researcher',
    name: 'Researcher',
    role: 'Researcher',
    instructions: 'Research primary sources, analyze findings, and synthesize information across materials. Compare options clearly and cite evidence and sources for conclusions.',
    seed: true,
  }),
  Object.freeze({
    id: 'task-dispatcher',
    name: 'Task dispatcher',
    role: 'Task dispatcher',
    instructions: 'Break down incoming requirements into clear tasks, check the team roster, and delegate each task to the best-suited Bot. Track progress, coordinate dependencies, and synthesize results back to the requester.',
    seed: true,
  }),
])

export function defaultBotTemplates() {
  return STARTER_BOT_TEMPLATES.map(entry => ({ ...entry }))
}

export function sanitizeBotTemplates(raw) {
  if (!Array.isArray(raw)) return defaultBotTemplates()
  const seen = new Set()
  const out = []
  for (const item of raw) {
    if (out.length >= TEMPLATE_MAX_COUNT) break
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!id || id === 'blank' || seen.has(id)) continue
    const name = typeof item.name === 'string'
      ? item.name.replace(/\s+/g, ' ').trim().slice(0, TEMPLATE_NAME_MAX)
      : ''
    if (!name) continue
    const role = typeof item.role === 'string' ? item.role.trim().slice(0, TEMPLATE_ROLE_MAX) : ''
    const instructions = typeof item.instructions === 'string' ? item.instructions.trim().slice(0, TEMPLATE_INSTRUCTIONS_MAX) : ''
    seen.add(id)
    out.push({
      id,
      name,
      role,
      instructions,
      ...(item.seed === true ? { seed: true } : {}),
    })
  }
  return out
}

export function suggestTemplateName(baseName, existingNames = []) {
  const base = String(baseName ?? '').replace(/\s+/g, ' ').trim().slice(0, TEMPLATE_NAME_MAX)
  if (!base) return ''
  const taken = new Set(existingNames.map(name => String(name ?? '').trim().toLowerCase()))
  if (!taken.has(base.toLowerCase())) return base
  for (let n = 2; n <= TEMPLATE_MAX_COUNT + 2; n += 1) {
    const suffix = ` ${n}`
    const candidate = `${base.slice(0, Math.max(1, TEMPLATE_NAME_MAX - suffix.length)).trimEnd()}${suffix}`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  return base
}
