// Thin wrapper preserving restrictBotTools / botToolAllowed entry points while
// delegating policy decisions to the deep BotAccessPolicy module.
import { allowedInheritedTools, evaluateTool, WORKSPACE_TOOLS } from './bot-access-policy.js'

export const workspace = WORKSPACE_TOOLS

export function restrictBotTools(agent, entries, relay, policyContext) {
  const allow = allowedInheritedTools(entries, relay, policyContext)
  // A missing or opaque registry must not grant access to the global tool list.
  try {
    return agent.ctx.tools.restrict({ allow })
  } catch (error) {
    // Another plugin can dispose an inherited entry between enumeration and
    // registration, and a name may exist only in this Agent's own layer.
    if (!allow.length) throw error
    return agent.ctx.tools.restrict({ allow: [] })
  }
}

export function botToolAllowed(rt, held, id, name) {
  if (!held) return false
  return evaluateTool(rt, id, name, {
    held,
    isRelay: held.relay === true,
    requireScoped: true,
    honorTaskPrefixSchema: true,
  }).allow
}
