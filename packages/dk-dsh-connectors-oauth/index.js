import {
  FIXED_CALLBACK_PORT,
  CIMD_CLIENT_ID,
  discover,
  resolveClient,
  beginBrowser,
  exchange,
  invalidGrant,
  refreshTokens,
  originOf,
  tokenEndpointOrigin,
  clientTrustScope,
  clientScopeMatches,
  lockError,
  rediscover,
  deviceBegin,
  devicePoll,
  closeCallbackServer,
  startRedirectServer,
  parseOAuthCallbackInput,
  createOAuthFlow,
} from './src/oauth.js'

import {
  DEFAULT_MAX_TOOLS_LIST_BYTES,
  ResponseTooLargeError,
  ConnectorUrlError,
  loopbackHttp,
  isAllowedConnectorUrl,
  redactGatewayText,
  createGateway,
  createBearerGateway,
} from './src/gateway.js'

import {
  GITHUB_CLIENT_ID,
  CATALOG,
  CONNECTOR_CATALOG,
  CATEGORIES,
  entryOf,
  secretPrefix,
  tokenSecretOf,
  refreshSecretOf,
  clientSecretOf,
  keySecretOf,
  envSecretOf,
  customId,
} from './src/catalog.js'

import {
  MAIL_TOOL_NAMES,
  PRESETS,
  IMAP_ID,
  presetOf,
  mailSecretName,
  connectImap,
  connectGmail,
  htmlToText,
  parseAddresses,
  allAddressesAllowed,
  formatMailSearchRows,
  formatMailMessages,
  install as installMailConnector,
  createMailConnector,
} from './src/mail/index.js'

import {
  X_PUBLIC_TOOL_NAMES,
  X_TOOL_NAMES,
  formatPosts,
  formatUser,
  formatThread,
  formatDms,
  install as installXConnector,
  createXConnector,
} from './src/x/index.js'

import {
  escapeHtml,
  preferredCallbackLang,
  renderOAuthCallbackPage,
  buildOAuthCallbackResponse,
  sendOAuthCallbackPage,
} from './src/callback-page.js'

import {
  SECRET_REF_PREFIX,
  SECRET_REF_PATTERN,
  SECRET_REF_GLOBAL,
  isSecretRef,
  matchSecretRefs,
} from './src/secret-refs.js'

import {
  output,
  defineTool,
} from './src/tool-def.js'

export {
  FIXED_CALLBACK_PORT,
  CIMD_CLIENT_ID,
  discover,
  resolveClient,
  beginBrowser,
  exchange,
  invalidGrant,
  refreshTokens,
  originOf,
  tokenEndpointOrigin,
  clientTrustScope,
  clientScopeMatches,
  lockError,
  rediscover,
  deviceBegin,
  devicePoll,
  closeCallbackServer,
  startRedirectServer,
  parseOAuthCallbackInput,
  createOAuthFlow,
  DEFAULT_MAX_TOOLS_LIST_BYTES,
  ResponseTooLargeError,
  ConnectorUrlError,
  loopbackHttp,
  isAllowedConnectorUrl,
  redactGatewayText,
  createGateway,
  createBearerGateway,
  GITHUB_CLIENT_ID,
  CATALOG,
  CONNECTOR_CATALOG,
  CATEGORIES,
  entryOf,
  secretPrefix,
  tokenSecretOf,
  refreshSecretOf,
  clientSecretOf,
  keySecretOf,
  envSecretOf,
  customId,
  MAIL_TOOL_NAMES,
  PRESETS,
  IMAP_ID,
  presetOf,
  mailSecretName,
  connectImap,
  connectGmail,
  htmlToText,
  parseAddresses,
  allAddressesAllowed,
  formatMailSearchRows,
  formatMailMessages,
  installMailConnector,
  createMailConnector,
  X_PUBLIC_TOOL_NAMES,
  X_TOOL_NAMES,
  formatPosts,
  formatUser,
  formatThread,
  formatDms,
  installXConnector,
  createXConnector,
  escapeHtml,
  preferredCallbackLang,
  renderOAuthCallbackPage,
  buildOAuthCallbackResponse,
  sendOAuthCallbackPage,
  SECRET_REF_PREFIX,
  SECRET_REF_PATTERN,
  SECRET_REF_GLOBAL,
  isSecretRef,
  matchSecretRefs,
  output,
  defineTool,
}

export const name = 'dk-dsh-connectors-oauth'
export const inject = []
export const provide = ['connectorsOAuth']

function resolveService(ctx, serviceName) {
  if (!ctx) return undefined
  if (typeof ctx.get === 'function') return ctx.get(serviceName)
  return ctx[serviceName]
}

function resolveToolsService(ctx) {
  return resolveService(ctx, 'tools')
}

function invokeDisposer(handle, tools, toolName) {
  if (typeof handle === 'function') {
    handle()
    return
  }
  if (handle && typeof handle.dispose === 'function') {
    handle.dispose()
    return
  }
  if (typeof tools?.unregister === 'function' && toolName) {
    tools.unregister(toolName)
  }
}

/**
 * Build a standalone DSH streamable-HTTP MCP client config pointing at the
 * non-extracting bearer gateway (containing only the per-process gateway nonce).
 */
export function createConnectorMcpConfig(id, gateway, extra = {}) {
  const connectorId = String(id ?? '').trim()
  if (!connectorId) throw new TypeError('Connector id must be a non-empty string')
  if (!gateway || typeof gateway.urlFor !== 'function' || typeof gateway.headers !== 'function') {
    throw new TypeError('A bearer gateway exposing urlFor() and headers() is required')
  }
  return {
    transport: 'streamable-http',
    serverName: extra.serverName ?? connectorId,
    url: gateway.urlFor(connectorId),
    headers: gateway.headers(),
    ...extra,
  }
}

/**
 * Bridge Cordis/DSH `tools` service to `addTeamTool`/`removeTeamTool` callbacks.
 */
export function createToolsAdapter(ctx) {
  const handles = new Map()
  const staged = new Map()
  let activeCtx = ctx
  let closed = false

  const registerNow = (def, targetCtx = activeCtx) => {
    const tools = resolveToolsService(targetCtx)
    if (!tools || typeof tools.register !== 'function') return false
    const prev = handles.get(def.name)
    if (prev) {
      handles.delete(def.name)
      invokeDisposer(prev, tools, def.name)
    }
    const handle = tools.register(def)
    handles.set(def.name, handle)
    return true
  }

  const addTeamTool = (def) => {
    if (closed || !def?.name) return
    staged.set(def.name, def)
    registerNow(def)
  }

  const removeTeamTool = (toolName) => {
    staged.delete(toolName)
    const tools = resolveToolsService(activeCtx)
    const handle = handles.get(toolName)
    if (handle !== undefined) {
      handles.delete(toolName)
      invokeDisposer(handle, tools, toolName)
      return
    }
    if (typeof tools?.unregister === 'function') {
      tools.unregister(toolName)
    }
  }

  const sync = (targetCtx = activeCtx) => {
    if (closed) return
    activeCtx = targetCtx
    const tools = resolveToolsService(targetCtx)
    if (!tools || typeof tools.register !== 'function') return
    for (const def of staged.values()) {
      if (!handles.has(def.name)) registerNow(def, targetCtx)
    }
  }

  const unregisterAll = () => {
    const tools = resolveToolsService(activeCtx)
    for (const [toolName, handle] of handles.entries()) {
      try { invokeDisposer(handle, tools, toolName) } catch {}
    }
    handles.clear()
  }

  let injectHandle
  if (!resolveToolsService(ctx) && typeof ctx?.inject === 'function') {
    try {
      injectHandle = ctx.inject(['tools'], function syncConnectorToolsOnReady(readyCtx) {
        sync(readyCtx ?? ctx)
        if (readyCtx && readyCtx !== ctx && typeof readyCtx.effect === 'function') {
          readyCtx.effect(() => () => {
            unregisterAll()
            activeCtx = ctx
          }, `${name}:tools-sync`)
        }
      })
    } catch {
      injectHandle = undefined
    }
  }

  const dispose = () => {
    if (closed) return
    closed = true
    unregisterAll()
    staged.clear()
    try {
      if (typeof injectHandle === 'function') injectHandle()
      else injectHandle?.dispose?.()
    } catch {}
  }

  return {
    addTeamTool,
    removeTeamTool,
    sync,
    dispose,
    get registeredNames() {
      return [...handles.keys()]
    },
  }
}

/**
 * Helper to mount/unmount gateway-backed MCP connectors cleanly against DSH
 * `mcpClientHost` or a caller-provided Cordis MCP plugin.
 */
export function createConnectorMcpMount(ctx, gateway) {
  const mounted = new Map()

  const getConfig = (id, extra = {}) => createConnectorMcpConfig(id, gateway, extra)

  const mount = (id, extra = {}) => {
    const config = getConfig(id, extra)
    const existing = mounted.get(id)
    if (existing) {
      try { existing.dispose?.() } catch {}
      mounted.delete(id)
    }

    const host = resolveService(ctx, 'mcpClientHost')
    if (host && typeof host.mount === 'function') {
      const handle = host.mount(config)
      const dispose = () => {
        mounted.delete(id)
        if (typeof handle === 'function') handle()
        else handle?.dispose?.()
      }
      mounted.set(id, { id, config, dispose })
      return { id, config, dispose }
    }

    const mcpPlugin = extra.plugin
    if (mcpPlugin && typeof ctx?.plugin === 'function') {
      const scope = typeof ctx.isolate === 'function' ? ctx.isolate(id) : ctx
      const fork = scope.plugin(mcpPlugin, config)
      const dispose = () => {
        mounted.delete(id)
        if (typeof fork === 'function') fork()
        else fork?.dispose?.()
      }
      mounted.set(id, { id, config, dispose })
      return { id, config, dispose }
    }

    const entry = {
      id,
      config,
      dispose: () => {
        mounted.delete(id)
      },
    }
    mounted.set(id, entry)
    return entry
  }

  const forget = (id) => {
    const entry = mounted.get(id)
    if (entry) {
      entry.dispose?.()
      mounted.delete(id)
    }
    try { gateway?.forget?.(id) } catch {}
  }

  const dispose = () => {
    for (const entry of mounted.values()) {
      try { entry.dispose?.() } catch {}
    }
    mounted.clear()
  }

  return { getConfig, mount, forget, dispose }
}

/**
 * Cordis DSH plugin entrypoint (`name`, `inject`, `apply`).
 */
export function apply(ctx, config = {}) {
  const disposers = []
  const toolsAdapter = createToolsAdapter(ctx)
  disposers.push(() => toolsAdapter.dispose())

  const wireRuntime = (raw) => {
    const opts = raw && typeof raw === 'object' ? { ...raw } : {}
    if (!opts.addTeamTool) opts.addTeamTool = toolsAdapter.addTeamTool
    if (!opts.removeTeamTool) opts.removeTeamTool = toolsAdapter.removeTeamTool
    return opts
  }

  const oauth = config.oauth
    ? createOAuthFlow(typeof config.oauth === 'object' ? config.oauth : {})
    : undefined
  if (oauth) disposers.push(() => oauth.close())

  const gateway = config.gateway
    ? createBearerGateway(typeof config.gateway === 'object' ? config.gateway : {})
    : undefined
  if (gateway) disposers.push(() => gateway.close())

  const mcpMount = gateway ? createConnectorMcpMount(ctx, gateway) : undefined
  if (mcpMount) disposers.push(() => mcpMount.dispose())

  const mail = config.mail
    ? createMailConnector(wireRuntime(config.mail))
    : undefined
  if (mail) disposers.push(() => mail.dispose())

  const x = config.x
    ? createXConnector(wireRuntime(config.x))
    : undefined
  if (x) disposers.push(() => x.dispose())

  let listenPromise
  if (gateway && config.autoListen) {
    listenPromise = gateway.listen()
  }

  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const fn of disposers.splice(0).reverse()) {
      try { fn() } catch {}
    }
  }

  const oauthHelpers = Object.freeze({
    FIXED_CALLBACK_PORT,
    CIMD_CLIENT_ID,
    discover,
    resolveClient,
    beginBrowser,
    exchange,
    invalidGrant,
    refreshTokens,
    originOf,
    tokenEndpointOrigin,
    clientTrustScope,
    clientScopeMatches,
    lockError,
    rediscover,
    deviceBegin,
    devicePoll,
    closeCallbackServer,
    startRedirectServer,
    parseOAuthCallbackInput,
  })

  const service = {
    name,
    catalog: CONNECTOR_CATALOG,
    categories: CATEGORIES,
    entryOf,
    oauth,
    oauthHelpers,
    gateway,
    mail,
    x,
    mcp: mcpMount,
    tools: toolsAdapter,
    ready: listenPromise ?? Promise.resolve(undefined),
    isAllowedConnectorUrl,
    createOAuthFlow,
    createBearerGateway,
    createGateway,
    createMailConnector,
    createXConnector,
    createConnectorMcpConfig,
    createConnectorMcpMount,
    dispose,
  }

  if (config.provideService !== false) {
    const serviceName = config.serviceName || 'connectorsOAuth'
    let disposeService
    if (typeof ctx?.provide === 'function') {
      disposeService = ctx.provide(serviceName, service)
    } else if (typeof ctx?.reflect?.provide === 'function') {
      disposeService = ctx.reflect.provide(serviceName, service)
    }
    if (!ctx?.fiber && typeof disposeService === 'function') {
      disposers.push(disposeService)
    }
  }

  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => dispose, name)
  } else if (typeof ctx?.on === 'function') {
    ctx.on('dispose', dispose)
  }

  return service
}

export default {
  name,
  inject,
  apply,
}
