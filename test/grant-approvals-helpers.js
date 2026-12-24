// Helpers for permission-v1 approval tests (task 02). Self-contained: does not
// require the optional @deepseek-ai testkit packages.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ROUTE } from '../src/host/constants.js'
import { install as installStore } from '../src/host/store.js'
import { install as installTools } from '../src/host/tools.js'
import { install as installChannel } from '../src/host/channel.js'
import { install as installRoster } from '../src/host/roster.js'
import { install as installFolders } from '../src/host/folders.js'
import { install as installExtraFolders } from '../src/host/extra-folders.js'
import { fakeContext } from './fake-ctx.js'

export function makeApprovalHarness(t, opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dk-grant-approval-'))
  const HARD_CONFLICT_TOOLS = new Set(['delegate_work', 'subagent', 'job_list'])
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const teamDir = join(root, 'team')
  const altDir = join(root, 'alt')
  for (const dir of [home, teamDir, altDir]) mkdirSync(dir, { recursive: true })
  const realAlt = realpathSync(altDir)

  const initialState = {
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: {
        id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: 'Run the team',
        permission: 'workspace-write', createdAt: 1,
      },
      b1: {
        id: 'b1', sessionId: 'b1', name: 'Worker', role: 'Engineer', instructions: 'Build things',
        permission: 'read-only',
        dshAccess: { mode: 'restrict', skills: false, deny: [], allow: [], selected: [] },
        createdAt: 2,
      },
      b2: {
        id: 'b2', sessionId: 'b2', name: 'Other', role: 'Engineer', instructions: 'Build other things',
        permission: 'read-only',
        dshAccess: { mode: 'restrict', skills: false, deny: [], allow: [], selected: [] },
        createdAt: 3,
      },
    },
    rooms: {}, agents: {}, sections: [], capabilities: { items: {} },
    exchanges: [], exchangeTurns: {}, works: {}, closedWorks: {}, pairLoops: {}, workSeq: 0,
    requests: {}, questions: {}, views: {}, resolvedViews: {}, closedCards: {}, closedCardSeqs: {},
    configProposals: opts.configProposals ?? {}, prefs: {}, switching: {}, contextParts: {},
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(initialState), 'utf8')

  const calls = { deliveries: [], yields: [], routes: {}, toolSources: new Map() }
  const cleanSourceOf = (value) => {
    if (value === undefined || value === null) return undefined
    if (typeof value === 'string') return { value }
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
  }
  const allSourcesOf = () => [...calls.toolSources.keys()]
  const sessions = new Map([['m1', { id: 'm1', header: { cwd: teamDir } }], ['b1', { id: 'b1', header: { cwd: teamDir } }], ['b2', { id: 'b2', header: { cwd: teamDir } }]])
  const presets = {
    'read-only': { sandbox: 'read-only', approval: 'ask' },
    'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
    'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
  }
  // Simulated live sources for grantIdentity (grant-records.js reads toolSources/skillSources/mcpSources).
  const toolSources = calls.toolSources
  const skillSources = new Map(opts.skillSources ?? [['office', { pluginId: 'bot-plugin:office', version: '1.0.0', scope: { resources: ['simulated'] } }]])
  const mcpSources = new Map(opts.mcpSources ?? [['docs', { server: 'docs', origin: 'https://docs.example/mcp', version: '2.1' }]])
  // Default fallback source so a plain tool id (asset_catalog) resolves; tests override via setSource.
  const defaultToolSource = (name) => ({ pluginId: 'host', version: '0.0.77', tool: name, scope: { resources: ['simulated'] } })
  const resolveTestIdentity = (rawId) => {
    const id = typeof rawId === 'string' ? rawId.trim() : ''
    if (id.startsWith('dsh:tool:')) {
      const name = id.slice('dsh:tool:'.length)
      if (HARD_CONFLICT_TOOLS.has(name)) return undefined
      if (toolSources.has(name)) {
        const found = toolSources.get(name)
        if (Array.isArray(found)) return undefined
        return `id|${id}|${JSON.stringify(cleanSourceOf(found))}`
      }
      if (opts.strictSources) return undefined
      return `id|${id}|${JSON.stringify(cleanSourceOf(defaultToolSource(name)))}`
    }
    if (id.startsWith('dsh:skill:')) {
      const name = id.slice('dsh:skill:'.length)
      const found = skillSources.get(name)
      if (found === undefined) return undefined
      if (Array.isArray(found)) return undefined
      return `id|${id}|${JSON.stringify(cleanSourceOf(found))}`
    }
    if (id.startsWith('dsh:mcp:')) {
      const rest = id.slice('dsh:mcp:'.length)
      const sep = rest.indexOf(':')
      const server = sep === -1 ? rest : rest.slice(0, sep)
      const runtimeToolName = sep === -1 ? undefined : rest.slice(sep + 1)
      const found = mcpSources.get(server)
      if (found === undefined) return undefined
      if (Array.isArray(found) && found.length !== 1) return undefined
      const source = Array.isArray(found) ? found[0] : found
      return `id|${id}|${JSON.stringify(cleanSourceOf({ ...source, runtimeToolName }))}`
    }
    return undefined
  }
  toolSources.set('asset_catalog', { pluginId: 'host', version: '0.0.77' })
  toolSources.set('asset_search', { pluginId: 'host', version: '0.0.77' })

  const ctx = fakeContext({
    services: {
      channel: { register: () => () => {} },
      permissionPresets: {
        catalog: () => ({ options: Object.keys(presets).map(value => ({ value, name: value })), defaultPreset: 'workspace-write' }),
        resolve: name => presets[name],
        set: () => {},
      },
    },
  })
  ctx.connection = { fetch: { register(def) { calls.routes[def.path] = def; return () => {} } } }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.systemPrompt = { section: () => () => {} }
  ctx.tools = {
    getAll: () => [
      { name: 'mcp__docs__search', description: 'Docs search' },
      { name: 'mcp__docs__read', description: 'Docs read' },
    ],
    guard: () => () => {},
    register: () => () => {},
  }
  ctx.skills = {
    list: async () => [...skillSources.keys()].map(name => ({ name })),
  }

  const rt = {
    ctx,
    home,
    dshHome: join(root, 'dsh-home'),
    statePath: join(home, 'state.json'),
    teamTools: [],
    teamToolsPaused: false,
    warn: () => {},
    info: () => {},
    readOnly: () => opts.readOnly ?? undefined,
    teamFolder: () => teamDir,
    defaultTeamFolder: () => teamDir,
    resolveAgent: async id => ({ id, session: sessions.get(id) ?? { id, header: { cwd: teamDir } } }),
    contextRuntime: { bumpEpoch: () => {} },
    reapplyToolMasks: () => {},
    followFolder: () => {},
    prepareBotPermission: async (bot, wanted) => ({
      refresh: async () => {},
      apply: () => { bot.permission = wanted; return Promise.resolve() },
      dispose: () => {},
    }),
    permissionCatalog: () => ({ options: Object.keys(presets).map(value => ({ value, name: value })), defaultPreset: 'workspace-write' }),
    secretsView: () => [],
    secretStoreStatus: () => ({ mode: 'plain', locked: false }),
    deliver: async payload => { calls.deliveries.push(payload) },
    yieldToolTurn: (exec, reason) => { calls.yields.push({ callId: exec.callId, reason }) },
    cachedCatalog: () => [],
    cachedDefault: () => null,
    defaultRef: () => null,
    capabilityLibraryView: () => [],
    capabilityStatusesView: () => ({}),
    activityView: () => ({}),
    workView: () => ({}),
    roomWorkView: () => ({}),
    approvalsView: () => [],
    hiddenBuiltinTools: () => new Set(),
    isBotSession: id => ['m1', 'b1', 'b2'].includes(id),
    isFolder: async () => true,
    real: async p => realpathSync(p),
    realBeyond: async p => p,
    guarded: async () => false,
    inData: async () => false,
    resolveModel: async ref => ref,
    resolveEffort: async (_m, e) => e,
    applyModel: async () => {},
    followEngine: async () => {},
    sessionModelScope: async (_s, scope) => scope,
    hasBotCapabilityTool: () => false,
    chatOwners: new Map([['m1', 'm1'], ['b1', 'b1'], ['b2', 'b2']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    taskOwners: new Map(),
    memoryEnabled: false,
    isolatedHost: true,
    config: {},
    // Grant hooks: identity/conflict are resolved live from the simulated sources below
    // (identity changes whenever a source changes; undefined when it is gone/duplicated).
    // NOTE: no rt.grantIdentity hook in the default harness: `liveGrantIdentity(rt, id)`
    // in grant-records honors that hook over the real digest, which would disagree with
    // roster's real-identity verification of approval records. Tests that simulate a
    // source swap change the simulated sources instead (the real digest follows).
    isHardConflictTool: (_unused, name) => HARD_CONFLICT_TOOLS.has(name),
    // grant-records sources
    toolSources: (query) => {
      if (query === undefined) return {}
      const known = toolSources.get(query)
      if (known !== undefined) return [structuredClone(known)]
      return opts.strictSources ? undefined : [defaultToolSource(query)]
    },
    skillSources: (name) => {
      if (name === undefined) return undefined
      const known = skillSources.get(name)
      return known === undefined ? undefined : structuredClone(known)
    },
    mcpSources: (server) => {
      if (server === undefined) return undefined
      const known = mcpSources.get(server)
      return known === undefined ? undefined : [structuredClone(known)]
    },
    mcpServers: { list: () => [] },
    catalogSkills: () => [],
    statePlugins: undefined,
    prepareStateCatalog: async () => {},
    loadSecrets: async () => {},
    syncModels: async () => {},
    bootstrap: async () => {},
    externalOwners: new Map(),
    externalPastOwners: new Set(),
  }
  mkdirSync(rt.dshHome, { recursive: true })

  installStore(rt)
  installFolders(rt)
  installExtraFolders(rt)
  installRoster(rt)
  installTools(rt)
  installChannel(rt)

  const proposeTool = rt.teamTools.find(tool => tool.name === 'propose_bot_config')
  assert.ok(proposeTool, 'propose_bot_config must be registered')

  const execTool = async (args, { sessionId = 'b1', callId = 'call-1' } = {}) => {
    const res = await proposeTool.execute(args, { agent: { id: sessionId }, callId })
    return String(res)
  }

  const routeResult = async (endpoint, payload = {}) => {
    const route = calls.routes[ROUTE]
    assert.ok(route, 'channel route must exist')
    const req = {
      method: 'POST',
      url: `http://127.0.0.1${ROUTE}`,
      headers: new Map([['origin', 'http://127.0.0.1']]),
      text: async () => JSON.stringify({ endpoint, payload }),
      json: async () => ({ endpoint, payload }),
    }
    const res = await route.fetch(req)
    return typeof res?.json === 'function' ? res.json() : res
  }
  const callChannel = (endpoint, payload) => routeResult(endpoint, payload)
  const answer = (id, approve, extra = {}) => callChannel('bot-config-proposal-answer', { id, approve, ...extra })
  const reopen = (id, version) => callChannel('bot-config-proposal-reopen', { id, ...(version !== undefined ? { version } : {}) })
  const view = () => callChannel('state', {})
  const proposalsView = async () => {
    const res = await view()
    assert.equal(res.ok, true, JSON.stringify(res))
    return res.value.configProposals
  }
  const allProposals = (botId) => rt.state.configProposals[botId] ?? []
  const setSource = (map, key, value) => { if (value === undefined) map.delete(key); else map.set(key, value) }
  const setToolSource = (name, value) => { if (value === undefined) toolSources.delete(name); else toolSources.set(name, value) }

  return {
    rt, root, home, teamDir, altDir: realAlt, calls, execTool, callChannel, answer, reopen, view, proposalsView,
    allProposals, proposeTool, toolSources, skillSources, mcpSources, setSource, setToolSource,
    persisted: () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')),
  }
}
