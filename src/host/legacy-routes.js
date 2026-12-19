// Pure legacy route-classification helpers and Batch 4 local-agent fallback stubs.
// Keeps core host modules (store, context-runtime, tools, bot-identity, turns, usage)
// decoupled from src/host/local-agents/ so removing local-agents leaves zero dangling imports.

export const PROFILE_SEPARATOR = '@'
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

// Local-agent routes live under their own prefix so CLI names never collide with DSH providers.
export const ROUTE_PREFIX = 'local-'
export const CUSTOM_PREFIX = `${ROUTE_PREFIX}acp-`

// Known built-in CLI route -> driver kind ('acp' | 'codex' | 'claude').
// Mirrors CLIS in src/host/local-agents/engines.js with zero runtime/driver imports.
const BUILTIN_ROUTE_KINDS = Object.freeze({
  'local-devin-cli': 'acp',
  'local-claude-code': 'claude',
  'local-codex-cli': 'codex',
  'local-cursor-cli': 'acp',
  'local-copilot-cli': 'acp',
  'local-gemini-cli': 'acp',
  'local-antigravity': 'acp',
  'local-opencode': 'acp',
  'local-cline': 'acp',
  'local-kilo': 'acp',
  'local-goose': 'acp',
  'local-grok-cli': 'acp',
  'local-kimi-cli': 'acp',
  'local-qwen-code': 'acp',
  'local-codebuddy': 'acp',
  'local-qoder': 'acp',
  'local-minimax-code': 'acp',
  'local-glm-cli': 'acp',
  'local-kiro-cli': 'acp',
  'local-factory-droid': 'acp',
  'local-auggie': 'acp',
  'local-mistral-vibe': 'acp',
  'local-junie': 'acp',
  'local-iflow': 'acp',
})

const hasBuiltinRoute = route => typeof route === 'string' && Object.hasOwn(BUILTIN_ROUTE_KINDS, route)

export const isValidProfileId = id => typeof id === 'string' && PROFILE_ID_RE.test(id)

export function splitProfileRoute(route) {
  if (typeof route !== 'string') return null
  const at = route.indexOf(PROFILE_SEPARATOR)
  if (at <= 0 || route.indexOf(PROFILE_SEPARATOR, at + 1) !== -1) return null
  const baseRoute = route.slice(0, at)
  const profileId = route.slice(at + 1)
  if (!hasBuiltinRoute(baseRoute) || !isValidProfileId(profileId)) return null
  return { baseRoute, profileId }
}

export const isProfileRoute = route => splitProfileRoute(route) !== null

// LEGACY: the route a ref saved before the prefix names, or undefined when its
// provider was never a local-agent route. Only the CLIs that shipped before the
// prefix (v0.3.2) were saved unprefixed: a later CLI's name, such as `qoder`,
// `antigravity` or `mistral-vibe`, is always a provider of that name (#1890,
// #2104). `opencode` is also DSH's own provider, so an old `opencode/...` ref is
// ambiguous: the caller decides on evidence.
const OLD_CUSTOM_PREFIX = 'acp-'
export const AMBIGUOUS_OLD_ROUTES = new Set(['opencode'])
const OLD_ROUTES = new Set(['devin-cli', 'claude-code', 'codex-cli', 'opencode', 'cursor-cli', 'gemini-cli', 'grok-cli', 'cline', 'qwen-code', 'goose'])
export const legacyRoute = (provider) => {
  if (typeof provider !== 'string') return undefined
  if (OLD_ROUTES.has(provider) && hasBuiltinRoute(`${ROUTE_PREFIX}${provider}`)) return `${ROUTE_PREFIX}${provider}`
  if (provider.startsWith(OLD_CUSTOM_PREFIX)) return `${ROUTE_PREFIX}${provider}`
  return undefined
}

// Slim route descriptor for core host callers (e.g. context-runtime reading `spec?.kind`).
// Full runtime specs (quota, signedIn, profileEnv, socketDir) remain in local-agents/engines.js.
export function engineOf(route, custom = []) {
  if (typeof route !== 'string') return undefined
  if (hasBuiltinRoute(route)) {
    return { id: route.slice(ROUTE_PREFIX.length), kind: BUILTIN_ROUTE_KINDS[route] }
  }
  if (route.startsWith(CUSTOM_PREFIX) && Array.isArray(custom)) {
    const entry = custom.find(agent => agent?.id === route.slice(CUSTOM_PREFIX.length))
    if (entry !== undefined) return { name: entry.name, kind: 'acp', command: entry.command, args: entry.args ?? [], custom: true }
  }
  return undefined
}

export const isLocalAgentRoute = route => typeof route === 'string' && (hasBuiltinRoute(route) || route.startsWith(CUSTOM_PREFIX) || isProfileRoute(route))

// An activity line starts with the tool's name, so only that name may mark a
// team call. Reading the whole line would treat a `dsbot/` path in a shell
// argument as the team server and hide real work from the group.
export const LOCAL_TEAM_TOOL = /^(?:mcp(?:__|_)dsbot(?=[_:]|$)|dsbot(?=[_:]|$))/i
export const localTeamCall = text => LOCAL_TEAM_TOOL.test(String(text ?? '').trim().split(/\s+/)[0] ?? '')

// Safe default stubs for Batch 4 (activated once src/host/local-agents/index.js is removed).
// Kept out of static `Object.assign(rt, ...)` during Batch 0 because scripts/rt-contract.mjs
// forbids adding new multi-provider rt.* overwrites while local-agents/index.js still installs them.
export const LOCAL_AGENT_STUBS = Object.freeze({
  isLocalAgentRoute,
  isLocalAgentRef: () => false,
  isLocalAgentInstalled: () => false,
  isLocalAgentAvailable: () => false,
  isLocalAgentSession: () => false,
  engineOf: () => undefined,
  engineOfBot: () => undefined,
  engineNameOf: ref => `the model ${ref}`,
  localAgentOf: () => undefined,
  localAgentBadge: () => undefined,
  localAgentCapability: () => undefined,
  localAgentRoutes: () => [],
  localAgentModels: async () => [],
  localAgentWorkspaceModels: async () => undefined,
  localAgentSessionCwd: () => undefined,
  withLocalAgentWorkspaceModels: (_provider, _scope, fn) => fn(),
  localAgentSupportsFork: () => false,
  ensureLocalAgentForkCapability: async () => false,
  forkLocalAgentSession: async () => undefined,
  forgetLocalAgentSession: () => undefined,
  pruneLocalAgentSessions: () => undefined,
  retainLocalAgentSession: () => () => {},
  closeLocalAgentSession: async () => undefined,
  localAgentLaunchPreset: () => undefined,
  localAgentContext: () => undefined,
  localAgentCompact: async () => 'unsupported',
  localAgentNote: async () => '',
  localAgentAsk: async () => '',
  localAgentTools: Object.freeze([]),
  notifyLocalAgentToolsChanged: () => undefined,
  localAgentsEndpoint: async () => {
    throw Object.assign(new Error('Local agents are not enabled'), { code: 'bot/invalid' })
  },
})

export function install(rt) {
  // P0-3: sole static owner of all local-agent rt.* members now that src/host/local-agents/ is removed.
  Object.assign(rt, {
    isLocalAgentRoute,
    isLocalAgentRef: () => false,
    isLocalAgentInstalled: () => false,
    isLocalAgentAvailable: () => false,
    isLocalAgentSession: () => false,
    engineOf: () => undefined,
    engineOfBot: () => undefined,
    engineNameOf: ref => `the model ${ref}`,
    localAgentOf: () => undefined,
    localAgentBadge: () => undefined,
    localAgentCapability: () => undefined,
    localAgentRoutes: () => [],
    localAgentModels: async () => [],
    localAgentWorkspaceModels: async () => undefined,
    localAgentSessionCwd: () => undefined,
    withLocalAgentWorkspaceModels: (_provider, _scope, fn) => fn(),
    localAgentSupportsFork: () => false,
    ensureLocalAgentForkCapability: async () => false,
    forkLocalAgentSession: async () => undefined,
    forgetLocalAgentSession: () => undefined,
    pruneLocalAgentSessions: () => undefined,
    retainLocalAgentSession: () => () => {},
    closeLocalAgentSession: async () => undefined,
    localAgentLaunchPreset: () => undefined,
    localAgentContext: () => undefined,
    localAgentCompact: async () => 'unsupported',
    localAgentNote: async () => '',
    localAgentAsk: async () => '',
    localAgentTools: Object.freeze([]),
    notifyLocalAgentToolsChanged: () => undefined,
    localAgentsEndpoint: async () => {
      throw Object.assign(new Error('Local agents are not enabled'), { code: 'bot/invalid' })
    },
  })
}
