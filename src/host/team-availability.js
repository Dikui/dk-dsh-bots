import {
  bumpBotSessionEpochs,
  defaultTeamGlobalToolIds,
  globalToolIdentity,
  pendingDefaultToolIds,
  planDefaultToolDecisions,
  readBotToolDefs,
  withAllBotLocks,
} from './bot-access-policy.js'
import { buildTeamCapabilities } from './team-capabilities.js'
import { reconcileBotProposals } from './grant-approvals.js'

const fields = { shared: 'disabledNames', tool: 'disabledTools', skill: 'disabledSkills', mcp: 'disabledMcpServers' }

function wrapWithTeamProposalReconcile(rt, tx) {
  let batches = []
  const rollbackBatches = () => {
    for (let i = batches.length - 1; i >= 0; i -= 1) batches[i].rollback()
    batches = []
  }
  return {
    tx: {
      apply: (...args) => {
        rollbackBatches()
        tx.apply(...args)
        batches = Object.keys(rt.state?.bots ?? {}).map(botId => reconcileBotProposals(rt, botId))
      },
      rollback: (...args) => {
        rollbackBatches()
        tx.rollback(...args)
      },
    },
    notify: () => {
      for (const batch of batches) batch.notify()
    },
  }
}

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
          if (enabled) {
            const { items } = await buildTeamCapabilities(rt)
            if (!items.some(row => row.id === id && row.globalEligible && row.globalIdentity === identity)
              || globalToolIdentity(rt, id) !== identity) {
              throw Object.assign(new Error('Tool unavailable or changed since review. Reload before granting access.'), { code: 'bot/conflict' })
            }
          }
          return withAllBotLocks(rt, async () => {
            const library = rt.state.capabilities
            const before = library.globalToolGrants
            const next = { ...before }
            if (enabled) next[id] = identity
            else delete next[id]
            const pending = pendingDefaultToolIds(rt.state)
            // An explicit choice wins even before registration, or if a paused
            // default has never been granted. Persist it in the same transaction.
            const decided = pending.includes(id)
            if (next[id] !== before?.[id] || decided) {
              const update = planDefaultToolDecisions(rt, {
                consumedIds: decided ? [id] : [],
                nextGlobalGrants: next,
              })
              if (enabled) {
                const reconciled = wrapWithTeamProposalReconcile(rt, update)
                await commit(reconciled.tx)
                reconciled.notify()
              } else {
                await commit(update)
              }
              bumpBotSessionEpochs(rt, Object.keys(rt.state.bots), 'global-tool-grants-changed')
              rt.reapplyToolMasks?.()
            }
            return { id, enabled }
          })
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
          const defs = kind === 'tool' && enabled && pendingDefaultToolIds(rt.state).length > 0
            ? await readBotToolDefs(rt)
            : undefined
          return withAllBotLocks(rt, async () => {
            const library = rt.state.capabilities
            const key = fields[kind]
            const before = library[key]
            const next = new Set(before ?? [])
            const availabilityChanged = next.has(name) === enabled
            if (availabilityChanged) {
              if (enabled) next.delete(name)
              else next.add(name)
            }
            const nextValues = [...next]
            const pending = kind === 'tool' && enabled ? pendingDefaultToolIds(rt.state) : []
            const live = pending.length > 0 && defs !== undefined
              ? new Set(defaultTeamGlobalToolIds(rt, defs, { disabledTools: next }))
              : undefined
            const unblocked = live ? pending.filter(id => live.has(id)) : []
            if (unblocked.length > 0) {
              const nextGrants = { ...library.globalToolGrants }
              for (const id of unblocked) {
                if (!Object.hasOwn(nextGrants, id)) nextGrants[id] = id
              }
              const update = planDefaultToolDecisions(rt, {
                consumedIds: unblocked,
                nextGlobalGrants: nextGrants,
                extraEdits: availabilityChanged ? [{ target: library, key, value: nextValues }] : [],
              })
              if (enabled) {
                const reconciled = wrapWithTeamProposalReconcile(rt, update)
                await commit(reconciled.tx)
                reconciled.notify()
              } else {
                await commit(update)
              }
              bumpBotSessionEpochs(rt, Object.keys(rt.state.bots), 'global-tool-grants-changed')
              rt.reapplyToolMasks?.()
            } else if (availabilityChanged) {
              const tx = {
                apply: () => { library[key] = nextValues },
                rollback: () => {
                  if (before === undefined) delete library[key]
                  else library[key] = before
                },
              }
              if (enabled) {
                const reconciled = wrapWithTeamProposalReconcile(rt, tx)
                await commit(reconciled.tx)
                reconciled.notify()
              } else {
                await commit(tx)
              }
              if (kind !== 'shared') {
                bumpBotSessionEpochs(rt, Object.keys(rt.state.bots), 'team-access-changed')
                rt.reapplyToolMasks?.()
              }
            }
            if (kind === 'shared') await rt.scheduleCapabilitiesReconcile?.()
            return { kind, name, enabled }
          })
        })
      },
    },
  }
}
