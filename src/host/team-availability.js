import { bumpBotSessionEpochs } from './bot-access-policy.js'
import { buildTeamCapabilities } from './team-capabilities.js'

const fields = { shared: 'disabledNames', tool: 'disabledTools', skill: 'disabledSkills', mcp: 'disabledMcpServers' }

// User-only. A pause is an overlay, never a rewrite of individual assignments.
export function teamAvailabilityRoutes(rt) {
  return {
    'team-capability-availability': {
      readOnly: false,
      handler: async ({ body }) => {
        const { kind, name, enabled } = body ?? {}
        if (typeof kind !== 'string' || !Object.hasOwn(fields, kind) || typeof name !== 'string' || !name || typeof enabled !== 'boolean') {
          throw Object.assign(new Error('Invalid team capability setting'), { code: 'bot/invalid' })
        }
        return rt.commitTeamAvailability(async commit => {
          const { items } = await buildTeamCapabilities(rt)
          if (!items.some(row => row.teamKind === kind && row.teamName === name)) {
            throw Object.assign(new Error('Capability missing or not independently controllable'), { code: 'bot/invalid' })
          }
          const library = rt.state.capabilities
          const key = fields[kind]
          const before = library[key]
          const next = new Set(before ?? [])
          if (next.has(name) === enabled) {
            if (enabled) next.delete(name)
            else next.add(name)
            await commit({
              apply: () => { library[key] = [...next] },
              rollback: () => {
                if (before === undefined) delete library[key]
                else library[key] = before
              },
            })
            if (kind !== 'shared') {
              bumpBotSessionEpochs(rt, Object.keys(rt.state.bots), 'team-access-changed')
              rt.reapplyToolMasks?.()
            }
          }
          if (kind === 'shared') await rt.scheduleCapabilitiesReconcile?.()
          return { kind, name, enabled }
        })
      },
    },
  }
}
