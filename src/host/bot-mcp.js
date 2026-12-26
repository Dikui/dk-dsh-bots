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
    const awaitReady = async () => {
      await scope?.ctx?.fiber?.await?.()
    }
    return { scoped, release: scope ? () => scope.dispose() : release, awaitReady }
  } catch (error) {
    void scope?.dispose()
    throw error
  }
}

export const CONNECTOR_OFF_TARGETS = Symbol.for('ds-bot.connectorOffTargets')

const BOT_CONNECTOR_DEFS = new WeakSet()
const BOT_CONNECTOR_SERVER_OF_DEF = new WeakMap()
// Per-rt refcounted map: rt -> Map<toolName, Map<serverName, number>>
const CONNECTOR_TOOLS_BY_RT = new WeakMap()

export function parseMcpToolServer(toolName) {
  if (typeof toolName !== 'string' || !toolName.startsWith('mcp__')) return undefined
  const rest = toolName.slice(5)
  const sep = rest.indexOf('__')
  return sep > 0 ? rest.slice(0, sep) : undefined
}

function recordConnectorTool(rt, def, serverName) {
  if (!def || typeof def.name !== 'string') return
  const server = serverName || parseMcpToolServer(def.name) || ''
  BOT_CONNECTOR_DEFS.add(def)
  BOT_CONNECTOR_SERVER_OF_DEF.set(def, server)
  if (!rt || typeof rt !== 'object') return
  let byTool = CONNECTOR_TOOLS_BY_RT.get(rt)
  if (!byTool) {
    byTool = new Map()
    CONNECTOR_TOOLS_BY_RT.set(rt, byTool)
  }
  let servers = byTool.get(def.name)
  if (!servers) {
    servers = new Map()
    byTool.set(def.name, servers)
  }
  servers.set(server, (servers.get(server) ?? 0) + 1)
}

function unrecordConnectorTool(rt, def) {
  if (!rt || typeof rt !== 'object' || !def || typeof def.name !== 'string') return
  const byTool = CONNECTOR_TOOLS_BY_RT.get(rt)
  const servers = byTool?.get(def.name)
  if (!servers) return
  const server = BOT_CONNECTOR_SERVER_OF_DEF.get(def) ?? parseMcpToolServer(def.name) ?? ''
  const next = (servers.get(server) ?? 0) - 1
  if (next <= 0) servers.delete(server)
  else servers.set(server, next)
  if (servers.size === 0) byTool.delete(def.name)
}

/** Whether `def` was registered by a Bots-own `bot-mcp.js` connector. */
export function isBotConnectorToolDef(def) {
  return Boolean(def && BOT_CONNECTOR_DEFS.has(def))
}

/** Whether `toolName` (or `toolDef`) belongs to an active Bots-own `bot-mcp.js` connector. */
export function isBotConnectorTool(rt, toolName, { server, toolDef } = {}) {
  if (toolDef && BOT_CONNECTOR_DEFS.has(toolDef)) {
    if (!server) return true
    return BOT_CONNECTOR_SERVER_OF_DEF.get(toolDef) === server
  }
  if (!rt || typeof rt !== 'object' || typeof toolName !== 'string') return false
  const servers = CONNECTOR_TOOLS_BY_RT.get(rt)?.get(toolName)
  if (!servers || servers.size === 0) return false
  return server ? servers.has(server) : true
}

export function mountBotConnector(rt, plugin, config) {
  if (!rt.addTeamTool || !rt.removeTeamTool) throw new Error('Bot connector registrar unavailable.')
  let closed = false
  const owned = new Set()
  const { scoped, release, awaitReady } = botMcpContext(rt.ctx, {
    register(rawDef) {
      if (closed || !rawDef?.name?.startsWith(`mcp__${config.serverName}__`)) throw new Error('Invalid Bot connector registration.')
      if (rt.teamTools.some(tool => tool.name === rawDef.name)) throw new Error(`Duplicate connector tool: ${rawDef.name}`)
      // Revocation takes effect on the next call even mid-turn: the executor
      // checks the session's current Bot grant before reaching the connector.
      const live = rawDef
      let wrapped = live
      if (typeof live?.execute === 'function') {
        wrapped = {
          ...live,
          async execute(args, exec) {
            const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id
            if (typeof sessionId === 'string' && typeof rt.extensionDecisionFor === 'function') {
              const decision = rt.extensionDecisionFor(sessionId, live.name)
              if (decision === false) {
                throw new Error(`Tool "${live.name}" is not authorized for this Bot.`)
              }
            }
            return live.execute(args, exec)
          },
        }
        if (typeof live.projectContent === 'function') {
          wrapped.projectContent = (...args) => live.projectContent(...args)
        }
      }
      recordConnectorTool(rt, wrapped, config?.serverName)
      rt.addTeamTool(wrapped)
      owned.add(wrapped)
      return () => {
        if (owned.delete(wrapped)) {
          unrecordConnectorTool(rt, wrapped)
          if (rt.teamTools.some(tool => tool === wrapped || tool?.name === wrapped.name)) rt.removeTeamTool(wrapped.name)
        }
      }
    },
  })
  let fiber
  const dispose = async () => {
    if (closed) return
    closed = true
    try {
      for (const def of owned) {
        unrecordConnectorTool(rt, def)
        if (rt.teamTools.some(tool => tool === def || tool?.name === def.name)) rt.removeTeamTool(def.name)
      }
      owned.clear()
    } finally {
      try { await fiber?.dispose() } finally { await release?.() }
    }
  }
  try {
    fiber = scoped.plugin(plugin, config)
    return {
      await: async () => {
        await awaitReady()
        return fiber.await()
      },
      dispose,
    }
  } catch (error) {
    void dispose().catch(() => {})
    throw error
  }
}
