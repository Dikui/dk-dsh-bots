import { defineTool } from '@deepseek-ai/dsh-tools'

// Never publish Bot-owned providers into the profile. A scoped loader shadows
// DSH's loader, which also prevents its native skill-catalog prompt injection.
export function installBotSkills(rt) {
  const providers = []
  rt.addBotSkillProvider = factory => {
    const entries = new Map()
    const ready = (async () => {
      try {
        const provider = factory()
        for (const candidate of await provider.list()) {
          entries.set(candidate.name, { candidate, get: () => provider.get(candidate) })
        }
      } catch (error) {
        rt.warn?.('ds-bot: bundled skill catalog unavailable: %s', error)
      }
    })()
    providers.push({ entries, ready })
  }
  const catalog = id => {
    const entries = new Map()
    if (!rt.isBotSession(id)) return entries
    for (const provider of providers) for (const [key, entry] of provider.entries) entries.set(key, entry)
    for (const skill of rt.botCapabilitySkills?.(id) ?? []) {
      if (!entries.has(skill.name)) entries.set(skill.name, { candidate: skill, get: () => skill })
    }
    return entries
  }
  const list = id => [...catalog(id).values()].map(({ candidate }) => ({
    name: candidate.name, description: candidate.description, source: candidate.source ?? 'runtime',
  }))
  const wait = () => Promise.all(providers.map(provider => provider.ready))
  rt.listBotSkills = async id => { await wait(); return list(id) }
  rt.ctx.systemPrompt?.section?.({
    name: 'bot-skills', order: 10311, interpolate: false,
    text({ agent }) {
      const id = agent?.session?.id ?? agent?.id
      const skills = list(id)
      return skills.length ? ['# Bot skills', 'Call skill with an exact name when applicable.', ...skills.map(({ name, description }) => `- ${name}: ${description}`)].join('\n') : ''
    },
  })
  rt.teamTools.push(defineTool({
    name: 'skill', description: 'Load a skill from this Bot’s own catalog.',
    parameters: { name: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute({ name }, exec) {
      const id = exec.agent?.session?.id ?? exec.agent?.id
      await wait()
      const skill = await catalog(id).get(name)?.get()
      if (!skill || !rt.isBotSession(id)) throw new Error('Skill is not available to this Bot.')
      const base = skill.resourceBase?.path
      return base ? `Skill directory: ${base}\n\n${skill.content}` : skill.content
    },
  }))
}
