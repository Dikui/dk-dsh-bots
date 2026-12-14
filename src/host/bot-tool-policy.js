// Inherit only stateless workspace operations enforced by the host sandbox.
// In particular, no native web, MCP, credentials, plugins, schedules, session
// search, delegation or skill namespace. Bot equivalents register one layer nearer.
const workspace = new Set([
  'read', 'read_image', 'glob', 'grep', 'write', 'edit', 'apply_patch', 'bash',
  'present', 'load_workspace_dependencies',
])

export function restrictBotTools(agent, entries, relay) {
  const allow = relay ? [] : [...new Set((entries ?? []).map(tool => tool?.name).filter(name => workspace.has(name)))]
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
  if (held.relay) return name === 'group_relay' && held.added?.has(name) === true
  if (held.added?.has(name)) return true
  if (!held.isolated) return false
  if (workspace.has(name)) return true
  if (rt.hasBotCapabilityTool?.(id, name)) return true
  if (name === 'run_code' || name === 'wait_for_script') return (rt.codeModeFor?.(id) ?? 'off') !== 'off'
  return rt.hasBotComputerTool?.(id, name) === true
}
