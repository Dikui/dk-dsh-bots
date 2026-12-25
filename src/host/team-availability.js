import { bumpBotSessionEpochs, globalToolIdentity, pendingDefaultToolIds } from './bot-access-policy.js'
import { buildTeamCapabilities } from './team-capabilities.js'

const fields = { shared: 'disabledNames', tool: 'disabledTools', skill: 'disabledSkills', mcp: 'disabledMcpServers' }

// User-only. A pause is an overlay, never a rewrite of individual assignments.
export function teamAvailabilityRoutes(rt) {
  return {
    'team-capability-allowlist': {
      readOnly: false,
      handler: async ({ body }) => {
        const { id, enabled, identity, confirmed } = body ?? {}
        if (typeof id !== 'string' || !/^dsh:tool:[\w.-]+$/.test(id) || typeof enabled !== 'boolean'
          || (enabled && (confirmed !== true || typeof identity !== 'string' || !identity))) {
          throw Object.assign(new Error('A specific tool and explicit team-wide confirmation are required.'), { code: 'bot/invalid' })
        }
        return rt.commitTeamAvailability(async commit => {
          const library = rt.state.capabilities
          const before = library.globalToolGrants
          const next = { ...before }
          if (enabled) {
            const { items } = await buildTeamCapabilities(rt)
            if (!items.some(row => row.id === id && row.globalEligible && row.globalIdentity === identity)
              || globalToolIdentity(rt, id) !== identity) {
              throw Object.assign(new Error('Tool unavailable or changed since review. Reload before granting access.'), { code: 'bot/conflict' })
            }
            next[id] = identity
          } else {
            // Removing an unavailable or changed source must remain possible.
            delete next[id]
          }
          const pending = pendingDefaultToolIds(rt.state)
          const previousPending = library.pendingDefaultToolIds
          // An explicit choice wins even before registration, or if a paused
          // default has never been granted. Persist it in the same transaction.
          const decided = pending.includes(id)
          if (next[id] !== before?.[id] || decided) {
            await commit({
              apply: () => {
                library.globalToolGrants = next
                if (decided) library.pendingDefaultToolIds = pending.filter(item => item !== id)
              },
              rollback: () => {
                if (before === undefined) delete library.globalToolGrants
                else library.globalToolGrants = before
                if (previousPending === undefined) delete library.pendingDefaultToolIds
                else library.pendingDefaultToolIds = previousPending
              },
            })
            bumpBotSessionEpochs(rt, Object.keys(rt.state.bots), 'global-tool-grants-changed')
            rt.reapplyToolMasks?.()
          }
          return { id, enabled }
        })
      },
    },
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
