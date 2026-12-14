import { createScope } from '@deepseek-ai/dsh-scope'

// The MCP client also reserves server names by scope, contributes instructions
// and resources, and can consult native auth services. Isolate the whole mount,
// not just the registry. Bot credentials are resolved before plugin startup.
export function botMcpContext(ctx, tools) {
  if (!ctx?.isolate) throw new Error('This runtime cannot isolate Bot MCP services.')
  const scope = ctx[Symbol.for('cordis.root')] ? createScope(ctx, {}) : undefined
  try {
    const scoped = (scope?.ctx ?? ctx).isolate('tools').isolate('credentials').isolate('mcpResources')
      .isolate('llm').isolate('systemPrompt').isolate('authorization')
    const release = scoped.provide('tools', tools)
    return { scoped, release: scope ? () => scope.dispose() : release }
  } catch (error) {
    void scope?.dispose()
    throw error
  }
}

export function mountBotConnector(rt, plugin, config) {
  if (!rt.addTeamTool || !rt.removeTeamTool) throw new Error('Bot connector registrar unavailable.')
  let closed = false
  const owned = new Set()
  const { scoped, release } = botMcpContext(rt.ctx, {
    register(def) {
      if (closed || !def?.name?.startsWith(`mcp__${config.serverName}__`)) throw new Error('Invalid Bot connector registration.')
      if (rt.teamTools.some(tool => tool.name === def.name)) throw new Error(`Duplicate connector tool: ${def.name}`)
      rt.addTeamTool(def)
      owned.add(def)
      return () => {
        if (owned.delete(def) && rt.teamTools.includes(def)) rt.removeTeamTool(def.name)
      }
    },
  })
  let fiber
  const dispose = async () => {
    if (closed) return
    closed = true
    try {
      for (const def of owned) if (rt.teamTools.includes(def)) rt.removeTeamTool(def.name)
      owned.clear()
    } finally {
      try { await fiber?.dispose() } finally { await release?.() }
    }
  }
  try {
    fiber = scoped.plugin(plugin, config)
    return { await: () => fiber.await(), dispose }
  } catch (error) {
    void dispose().catch(() => {})
    throw error
  }
}
