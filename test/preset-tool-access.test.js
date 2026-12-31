// Regression: tools registered under standard were invisible to Bot discovery.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope'
import * as native from '@deepseek-ai/dsh-tool-registry-native'
import Tools from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { inspectBotDshCapabilities, isLiveDshCapability, normalizeDshAccess, readBotToolDefs, readHostToolDefs, readPluginInventory } from '../src/host/bot-access-policy.js'
import { buildTeamCapabilities } from '../src/host/team-capabilities.js'
import { teamAvailabilityRoutes } from '../src/host/team-availability.js'
import { install as installCapabilities } from '../src/host/capabilities.js'
import { install as installStore } from '../src/host/store.js'
import { install as installTools, output } from '../src/host/tools.js'

async function setup(t, { beforeAcquire } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'bots-preset-'))
  const statePath = join(home, 'state.json')
  const agent = { id: 'b', session: { id: 'b', header: { agentPreset: 'standard' } } }
  const chief = { id: 'chief', sessionId: 'chief', name: 'Chief', role: 'Lead', model: 'deepseek/v4', createdAt: 0 }
  const bot = { id: 'b', sessionId: 'b', name: 'Bot', role: 'Helper', model: 'deepseek/v4', createdAt: 1,
    dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] } }
  writeFileSync(statePath, JSON.stringify({ version: 1, mainBotIds: ['chief'], bots: { chief, b: bot }, capabilities: { items: {} } }))
  const ctx = new Context()
  ctx.provide('systemPrompt', { tools: () => () => {}, section: () => () => {} })
  await ctx.plugin(Tools)
  await ctx.plugin(native)
  const key = {}
  const preset = createScope(ctx, key)
  bindScopeParent(agent, key)
  const local = createScope(ctx, agent)
  await local.ctx.plugin({ inject: ['tools'], apply(c) { agent.ctx = c } })
  // Only the YAML roster is simulated. The scope chain, registrations and restrictions are DSH's.
  let leases = 0
  ctx.provide('agentPresets', { async acquireScope(id) {
    if (id !== 'standard') throw new Error('Unknown preset')
    beforeAcquire?.(preset.ctx)
    leases++
    return { key, async [Symbol.asyncDispose]() { leases-- } }
  } })
  t.after(async () => {
    await local.dispose()
    await preset.dispose()
    await ctx.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    assert.equal(leases, 0)
  })
  const rt = { ctx, home, statePath, warn: console.warn, teamTools: [], isolatedHost: true, capabilityLibraryView: () => [], loadSecrets: async () => {} }
  installStore(rt)
  const register = (name, host = preset.ctx) => host.get('tools').register({ name, description: name,
    parameters: { type: 'object', properties: {} }, output, execute: async () => name })
  return { rt, register, agent, preset, presetKey: key, tools: ctx.get('tools') }
}

test('Bot catalog and grant checks see standard before isolation, never agent-local tools', async t => {
  const { rt, register, agent, tools } = await setup(t)
  register('host_only', rt.ctx)
  const remove = register('preset_only')
  register('private_only', agent.ctx)
  await rt.load()
  installTools(rt)
  rt.hideBotUnusedTools(agent)
  assert.equal(tools.get('preset_only', agent), undefined)
  const { items } = await buildTeamCapabilities(rt)
  const ids = items.filter(row => row.globalEligible).map(row => row.id)
  assert.deepEqual(ids, ['dsh:tool:host_only', 'dsh:tool:preset_only'])
  const view = await inspectBotDshCapabilities(rt, 'b')
  assert.equal(view.dshTools.find(row => row.name === 'preset_only')?.blockedReason, 'not selected')
  assert.equal(await isLiveDshCapability(rt, 'dsh:tool:preset_only'), true)
  assert.equal(await isLiveDshCapability(rt, 'dsh:tool:private_only'), false)
  remove()
  assert.equal(await isLiveDshCapability(rt, 'dsh:tool:preset_only'), false)
})

test('startup seeds standard defaults as inherited grants without granting unrelated tools', async t => {
  const { rt, register, agent, tools } = await setup(t)
  for (const name of ['read', 'bash', 'grep', 'subagent', 'custom_query']) register(name)
  await rt.load()
  assert.deepEqual(rt.state.capabilities.globalToolGrants, {
    'dsh:tool:read': 'dsh:tool:read', 'dsh:tool:grep': 'dsh:tool:grep', 'dsh:tool:bash': 'dsh:tool:bash',
  })
  assert.deepEqual(rt.botOf('b').dshAccess.selected, [])
  installTools(rt)
  rt.hideBotUnusedTools(agent)
  assert.equal(tools.get('read', agent)?.name, 'read')
  assert.equal(tools.get('subagent', agent), undefined)
  assert.equal(tools.get('custom_query', agent), undefined)
  const { items } = await buildTeamCapabilities(rt)
  assert.equal(items.find(row => row.id === 'dsh:tool:bash')?.globalAllowed, true)
  const report = await rt.teamTools.find(tool => tool.name === 'list_capabilities').execute({}, { agent })
  assert.match(report, /selected=\(none\) \(individual only\); team allowlist=.*dsh:tool:read/)
  assert.match(report, /- read — enabled \[dsh:tool:read\]/)
})

test('preset restrictions are not bypassed by root discovery, and preset MCP grants use exact tools', async t => {
  const { rt, register, preset } = await setup(t)
  register('read', rt.ctx)
  preset.ctx.get('tools').restrict({ deny: ['read'] })
  register('mcp__docs__search')
  await rt.load()
  assert.equal(await isLiveDshCapability(rt, 'dsh:tool:read'), false)
  assert.equal(rt.state.capabilities.globalToolGrants?.['dsh:tool:read'], undefined)
  assert.equal(await isLiveDshCapability(rt, 'dsh:mcp:docs:mcp__docs__search'), true)
  assert.deepEqual((await inspectBotDshCapabilities(rt, 'b')).dshMcpServers, ['docs'])
})

test('team grant, pause, resume and revoke refresh a held Bot scope without reopening the session', async t => {
  const { rt, register, agent, tools } = await setup(t)
  register('custom_query')
  installCapabilities(rt)
  await rt.load()
  installTools(rt)
  rt.hideBotUnusedTools(agent)
  const routes = teamAvailabilityRoutes(rt)
  const id = 'dsh:tool:custom_query'
  const grant = enabled => routes['team-capability-allowlist'].handler({ body: { id, enabled, confirmed: true, identity: id } })
  const available = enabled => routes['team-capability-availability'].handler({ body: { kind: 'tool', name: 'custom_query', enabled } })
  const visible = () => tools.get('custom_query', agent)?.name
  assert.equal(visible(), undefined)
  await grant(true)
  assert.equal(visible(), 'custom_query')
  await available(false)
  assert.equal(visible(), undefined)
  await available(true)
  assert.equal(visible(), 'custom_query')
  await grant(false)
  assert.equal(visible(), undefined)
  assert.deepEqual(rt.botOf('b').dshAccess.selected, [])
})

test('a late preset default reaches an already isolated agent and stays revoked after re-registration', async t => {
  const { rt, register, agent, tools } = await setup(t)
  register('read')
  installCapabilities(rt)
  await rt.load()
  installTools(rt)
  rt.hideBotUnusedTools(agent)
  const remove = register('grep')
  await t.waitFor(() => assert.equal(tools.get('grep', agent)?.name, 'grep'))
  const routes = teamAvailabilityRoutes(rt)
  await routes['team-capability-allowlist'].handler({ body: { id: 'dsh:tool:grep', enabled: false } })
  remove()
  register('grep')
  register('glob')
  await t.waitFor(() => assert.equal(tools.get('glob', agent)?.name, 'glob'))
  assert.equal(tools.get('grep', agent), undefined)
  assert.equal(tools.get('read', agent)?.name, 'read')
})

test('a change during failed startup discovery is retried without seeding from the unrestricted root', async t => {
  let activating = true
  const { rt, register, preset } = await setup(t, { beforeAcquire() {
    if (!activating) return
    activating = false
    register('grep')
    throw new Error('preset not ready')
  } })
  register('bash', rt.ctx)
  preset.ctx.get('tools').restrict({ deny: ['bash'] })
  await rt.load()
  assert.equal(rt.state.capabilities.globalToolGrants, undefined)
  await t.waitFor(() => assert.deepEqual(rt.state.capabilities.globalToolGrants, { 'dsh:tool:grep': 'dsh:tool:grep' }), { timeout: 1500 })
})

test('missing, broken, or incompatible standard presets never probe improperly or seed root tools', async t => {
  const createCase = async ({ listed, sections, registerOnRoot = false, installed = true }) => {
    const home = mkdtempSync(join(tmpdir(), 'bots-preset-guard-'))
    const statePath = join(home, 'state.json')
    writeFileSync(statePath, JSON.stringify({
      version: 1,
      mainBotIds: ['b'],
      bots: { b: { id: 'b', sessionId: 'b', name: 'Bot', role: 'Helper', model: 'deepseek/v4', createdAt: 1,
        dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] } } },
      capabilities: { items: {} },
    }))
    const ctx = new Context()
    ctx.provide('systemPrompt', {
      tools: () => () => {},
      section: () => () => {},
      ...(sections ? { assemble: async () => ({ sections }) } : {}),
    })
    await ctx.plugin(Tools)
    await ctx.plugin(native)
    const key = {}
    const preset = createScope(ctx, key)
    const probes = []
    let leases = 0
    ctx.provide('agentPresets', {
      list: async () => listed,
      async acquireScope(id) {
        probes.push(id)
        leases++
        return { key, async [Symbol.asyncDispose]() { leases-- } }
      },
    })
    t.after(async () => {
      await preset.dispose()
      await ctx.fiber.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
      assert.equal(leases, 0)
    })
    const host = registerOnRoot ? ctx : preset.ctx
    host.get('tools').register({ name: 'read', description: 'read',
      parameters: { type: 'object', properties: {} }, output, execute: async () => 'read' })
    const rt = { ctx, home, statePath, warn: console.warn, teamTools: [], isolatedHost: true, installed, capabilityLibraryView: () => [], loadSecrets: async () => {} }
    installStore(rt)
    return { rt, probes }
  }

  for (const listed of [[{ id: 'research' }], [{ id: 'standard', broken: 'bad' }]]) {
    const { rt, probes } = await createCase({ listed, registerOnRoot: true })
    await rt.load()
    const { items } = await buildTeamCapabilities(rt)
    assert.equal(items.some(row => row.id === 'dsh:tool:read'), false)
    assert.equal(await isLiveDshCapability(rt, 'dsh:tool:read'), false)
    assert.deepEqual(probes, [])
    assert.equal(rt.state.capabilities.globalToolGrants, undefined)
  }

  const incompatible = await createCase({
    listed: [{ id: 'standard' }],
    sections: [{ name: 'minimal-persona' }],
    installed: true,
  })
  await incompatible.rt.load()
  assert.deepEqual(incompatible.probes, ['standard'])
  assert.equal(incompatible.rt.state.capabilities.globalToolGrants, undefined)
})

test('MCP server shorthand expands from Standard scope and excludes root-only restricted tools', async t => {
  const { rt, register, agent, preset } = await setup(t)
  register('mcp__docs__hidden', rt.ctx)
  preset.ctx.get('tools').restrict({ deny: ['mcp__docs__hidden'] })
  register('mcp__docs__search')
  await rt.load()
  assert.deepEqual(normalizeDshAccess({ mode: 'restrict', selected: ['dsh:mcp:docs'] }, { rt }).selected, [])
  assert.deepEqual(
    normalizeDshAccess({ mode: 'restrict', selected: ['dsh:mcp:docs'] }, { rt, toolDefs: await readBotToolDefs(rt) }).selected,
    ['dsh:mcp:docs:mcp__docs__search'],
  )
  installTools(rt)
  const propose = rt.teamTools.find(tool => tool.name === 'propose_bot_config')
  const proposed = await propose.execute(
    { reason: 'Read docs', changes: { dshAccess: { mode: 'restrict', selected: ['dsh:mcp:docs'] } } },
    { agent, callId: 'mcp-shorthand-1' },
  )
  assert.doesNotMatch(String(proposed), /mcp__docs__hidden/)
  const proposals = rt.state.configProposals?.b ?? []
  assert.deepEqual(proposals[0]?.accessItems?.map(item => item.capability), ['dsh:mcp:docs:mcp__docs__search'])

  const { createRuntime } = await import('../index.js')
  const home = mkdtempSync(join(tmpdir(), 'bots-mcp-update-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b'],
    bots: { b: { id: 'b', sessionId: 'b', name: 'Bot', role: 'Helper', model: 'deepseek/v4', createdAt: 1,
      dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] } } },
    capabilities: { items: {} },
  }))
  const fullCtx = new Context()
  fullCtx.provide('systemPrompt', { tools: () => () => {}, section: () => () => {} })
  await fullCtx.plugin(Tools)
  await fullCtx.plugin(native)
  const pKey = {}
  const pScope = createScope(fullCtx, pKey)
  fullCtx.provide('agentPresets', {
    list: async () => [{ id: 'standard' }],
    acquireScope: async id => {
      if (id !== 'standard') throw new Error('Unknown preset')
      return { key: pKey, async [Symbol.asyncDispose]() {} }
    },
  })
  fullCtx.provide('connection', { fetch: { register: () => () => {} } })
  fullCtx.provide('llm', { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) })
  fullCtx.provide('workspaceRegistry', { archiveSession: async () => {} })
  fullCtx.provide('sessionController', { create: async () => ({ sessionId: 'x' }), resolveAgent: async () => ({ agent: { session: { id: 'b', seq: 1 } } }), selectModel: async () => {} })
  fullCtx.provide('sessionTitle', { rename: async () => {} })
  fullCtx.provide('sessions', { flush: async () => {} })
  fullCtx.get('tools').register({ name: 'mcp__docs__hidden', description: 'hidden',
    parameters: { type: 'object', properties: {} }, output, execute: async () => 'hidden' })
  pScope.ctx.get('tools').restrict({ deny: ['mcp__docs__hidden'] })
  pScope.ctx.get('tools').register({ name: 'mcp__docs__search', description: 'search',
    parameters: { type: 'object', properties: {} }, output, execute: async () => 'search' })
  const fullRt = createRuntime(fullCtx, { home })
  t.after(async () => {
    await pScope.dispose()
    await fullCtx.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await fullRt.load()
  const updated = await fullRt.updateBot('b', { dshAccess: { mode: 'restrict', skills: true, allow: [], deny: [], selected: ['dsh:mcp:docs'] } })
  assert.deepEqual(updated.dshAccess.selected, ['dsh:mcp:docs:mcp__docs__search'])
})

test('preset-scoped AgentToolRegistry tools are discovered, seeded, and filtered without bypassing restrictions', async t => {
  const { rt, preset, agent, tools } = await setup(t)
  const webRegistry = new AgentToolRegistry()
  webRegistry.register({
    name: 'web_search',
    description: 'Search the web',
    parameters: { type: 'object', properties: {} },
    output,
    execute: async () => 'search',
  })
  webRegistry.register({
    name: 'web_fetch',
    description: 'Fetch a web page',
    parameters: { type: 'object', properties: {} },
    output,
    execute: async () => 'fetch',
  })
  webRegistry.register({
    name: 'exit_plan_mode',
    description: 'Exit plan mode',
    parameters: { type: 'object', properties: {} },
    output,
    execute: async () => 'exit',
  })
  preset.ctx.get('tools').include(webRegistry)

  const rootDynamic = new AgentToolRegistry()
  rootDynamic.register({
    name: 'denied_dynamic',
    description: 'Denied dynamic tool',
    parameters: { type: 'object', properties: {} },
    output,
    execute: async () => 'denied',
  })
  rt.ctx.get('tools').include(rootDynamic)
  preset.ctx.get('tools').restrict({ deny: ['denied_dynamic'] })

  const defs = await readBotToolDefs(rt)
  assert.equal(defs.find(def => def.name === 'web_search')?.description, 'Search the web')
  assert.equal(defs.find(def => def.name === 'web_fetch')?.description, 'Fetch a web page')
  assert.equal(defs.some(def => def.name === 'denied_dynamic'), false)

  await rt.load()
  assert.deepEqual(rt.state.capabilities.globalToolGrants, {
    'dsh:tool:web_search': 'dsh:tool:web_search',
    'dsh:tool:web_fetch': 'dsh:tool:web_fetch',
  })
  assert.equal(rt.state.capabilities.globalToolGrants['dsh:tool:denied_dynamic'], undefined)
  assert.equal(rt.state.capabilities.globalToolGrants['dsh:tool:exit_plan_mode'], undefined)

  const { items } = await buildTeamCapabilities(rt)
  const webSearchRow = items.find(row => row.id === 'dsh:tool:web_search')
  const webFetchRow = items.find(row => row.id === 'dsh:tool:web_fetch')
  const exitPlanRow = items.find(row => row.id === 'dsh:tool:exit_plan_mode')
  assert.equal(webSearchRow?.globalEligible, true)
  assert.equal(webSearchRow?.meta?.assignable, true)
  assert.equal(webFetchRow?.globalEligible, true)
  assert.equal(webFetchRow?.meta?.assignable, true)
  assert.equal(items.some(row => row.id === 'dsh:tool:denied_dynamic'), false)
  assert.equal(exitPlanRow?.meta?.assignable, false)
  assert.ok(exitPlanRow?.meta?.reasons?.includes('hard-conflict'))

  assert.equal(await isLiveDshCapability(rt, 'dsh:tool:web_search'), true)
  assert.equal(await isLiveDshCapability(rt, 'dsh:tool:web_fetch'), true)
  assert.equal(await isLiveDshCapability(rt, 'dsh:tool:denied_dynamic'), false)

  installTools(rt)
  const view = await inspectBotDshCapabilities(rt, 'b')
  assert.equal(view.dshTools.find(row => row.name === 'web_search')?.description, 'Search the web')
  assert.equal(view.dshTools.find(row => row.name === 'web_fetch')?.description, 'Fetch a web page')
  assert.equal(view.dshTools.some(row => row.name === 'exit_plan_mode'), false)
  assert.equal(view.dshTools.some(row => row.name === 'denied_dynamic'), false)

  const report = await rt.teamTools.find(tool => tool.name === 'list_capabilities').execute({}, { agent })
  assert.match(report, /- web_search — enabled \[dsh:tool:web_search\] — Search the web/)
  assert.match(report, /- web_fetch — enabled \[dsh:tool:web_fetch\] — Fetch a web page/)
  assert.doesNotMatch(report, /exit_plan_mode/)
  assert.doesNotMatch(report, /denied_dynamic/)
  rootDynamic.set(agent, ['denied_dynamic'])
  assert.equal(tools.get('denied_dynamic', agent), undefined)

  // When private `tools.layers` is absent, fallback only appends `known \ restrictable` (own layer)
  // so restricted inherited tools are never resurrected.
  const stubTools = {
    getAll: () => [{ name: 'read' }],
    names: () => ({
      known: new Set(['read', 'denied_inherited', 'web_search']),
      restrictable: new Set(['read', 'denied_inherited']),
    }),
  }
  const fallbackDefs = readHostToolDefs({ ctx: { get: k => (k === 'tools' ? stubTools : undefined) } }, {})
  assert.deepEqual(fallbackDefs.map(def => def.name), ['read', 'web_search'])
})

test('activating an inherited tool group does not grant its unselected tools or survive revocation', async t => {
  const { rt, agent, tools } = await setup(t)
  const group = new AgentToolRegistry()
  const definition = name => ({ name, description: name, output, parameters: { type: 'object', properties: {} }, execute: async () => name })
  group.register(definition('sample_query'))
  group.register(definition('sample_change'))
  tools.include(group)
  tools.register({ ...definition('open_sample'), async execute(_, exec) {
    group.set(exec.agent, ['sample_query', 'sample_change'])
    return 'ready'
  } })
  await rt.load()
  const { grantIdentity } = await import('../src/host/grant-records.js')
  const bot = rt.botOf('b')
  bot.dshAccess.selected = ['dsh:tool:open_sample', 'dsh:tool:sample_query']
  bot.grantRecords = bot.dshAccess.selected.map(id => ({ id, kind: 'tool', identity: grantIdentity(rt, id) }))
  installTools(rt)
  rt.hideBotUnusedTools(agent)
  assert.equal(tools.get('sample_query', agent), undefined)
  await tools.get('open_sample', agent).execute({}, { agent })
  assert.equal(tools.get('sample_query', agent)?.name, 'sample_query')
  assert.equal(tools.get('sample_change', agent), undefined)
  assert.equal(tools.get('sample_query', {}), undefined)
  bot.dshAccess.selected = ['dsh:tool:open_sample']
  bot.grantRecords = bot.grantRecords.filter(record => record.id === 'dsh:tool:open_sample')
  rt.reapplyToolMasks()
  await tools.get('open_sample', agent).execute({}, { agent })
  assert.equal(tools.get('sample_query', agent), undefined)
})

test('preset-scoped AgentToolRegistry late include/activation honors grants, deny, pause, and relay', async t => {
  const { rt, preset, presetKey, agent, tools } = await setup(t)
  const webRegistry = new AgentToolRegistry()
  webRegistry.register({
    name: 'web_search',
    description: 'Search the web',
    parameters: { type: 'object', properties: {} },
    output,
    execute: async () => 'search',
  })
  webRegistry.register({
    name: 'web_fetch',
    description: 'Fetch a web page',
    parameters: { type: 'object', properties: {} },
    output,
    execute: async () => 'fetch',
  })

  await rt.load()
  const { grantIdentity } = await import('../src/host/grant-records.js')
  rt.botOf('b').dshAccess = { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:web_search'] }
  rt.botOf('b').grantRecords = [{ id: 'dsh:tool:web_search', kind: 'tool', identity: grantIdentity(rt, 'dsh:tool:web_search') }]

  installTools(rt)
  // Isolate BEFORE `dsh-tool-web` even includes its AgentToolRegistry in the preset scope.
  rt.hideBotUnusedTools(agent)
  assert.equal(tools.get('web_search', agent), undefined)
  assert.equal(tools.get('web_fetch', agent), undefined)

  // Now simulate late plugin mount + Agent activation after isolation has already run.
  preset.ctx.get('tools').include(webRegistry)
  await new Promise(resolve => setImmediate(resolve))
  rt.reapplyToolMasks?.()
  webRegistry.set(agent, ['web_search', 'web_fetch'])
  assert.equal(tools.get('web_search', agent)?.name, 'web_search')
  assert.equal(tools.get('web_fetch', agent), undefined)

  // dshAccess.deny blocks an authorized preset dynamic tool.
  rt.botOf('b').dshAccess = { mode: 'restrict', skills: true, deny: ['web_search'], allow: [], selected: ['dsh:tool:web_search'] }
  rt.reapplyToolMasks?.()
  assert.equal(tools.get('web_search', agent), undefined)

  // Team pause blocks it even when not in personal deny.
  rt.botOf('b').dshAccess = { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:web_search'] }
  rt.state.capabilities.disabledTools = ['web_search']
  rt.reapplyToolMasks?.()
  assert.equal(tools.get('web_search', agent), undefined)

  // Restore team pause and verify relay session never receives preset dynamic web tools.
  rt.state.capabilities.disabledTools = []
  rt.reapplyToolMasks?.()
  assert.equal(tools.get('web_search', agent)?.name, 'web_search')

  const relayAgent = { id: 'r1-relay', session: { id: 'r1-relay', header: { agentPreset: 'standard' } } }
  bindScopeParent(relayAgent, presetKey)
  const relayLocal = createScope(rt.ctx, relayAgent)
  await relayLocal.ctx.plugin({ inject: ['tools'], apply(c) { relayAgent.ctx = c } })
  t.after(() => relayLocal.dispose())
  rt.state.rooms = { 'r1-relay': { id: 'r1-relay', sessionId: 'r1-relay' } }
  rt.hideBotUnusedTools(relayAgent)
  webRegistry.set(relayAgent, ['web_search', 'web_fetch'])
  assert.equal(tools.get('web_search', relayAgent), undefined)
  assert.equal(tools.get('web_fetch', relayAgent), undefined)
})

test('readPluginInventory, buildTeamCapabilities, and list_capabilities merge standard preset enablement safely', async t => {
  const { rt, agent } = await setup(t)
  const rootEntries = [
    { entryId: 'include:tool-web', moduleName: '@deepseek-ai/dsh-tool-web', label: 'tool-web', enabled: false },
    { entryId: 'include:tool-subagent', moduleName: '@deepseek-ai/dsh-tool-subagent', label: 'tool-subagent', enabled: false },
    { entryId: 'include:tool-subagent-fork', moduleName: '@deepseek-ai/dsh-tool-subagent', label: 'tool-subagent-fork', enabled: false },
    { entryId: 'include:tool-workflow', moduleName: '@deepseek-ai/dsh-tool-workflow', label: 'tool-workflow', enabled: false },
  ]
  let currentSnap = { entries: rootEntries }
  rt.ctx.provide('pluginInventory', { list: async () => currentSnap })
  // Test realistic numeric Cordis FiberState.ACTIVE === 2 on a conditional row, and omit
  // tool-subagent-fork completely so it must NOT inherit tool-subagent via moduleName fallback.
  rt.ctx.get('agentPresets').compositionInventory = async () => ([
    {
      id: 'standard',
      rows: [
        { entryId: 'tool-web', moduleName: '@deepseek-ai/dsh-tool-web', enabled: 'conditional', fiberState: 2 },
        { entryId: 'delegation:tool-subagent', moduleName: '@deepseek-ai/dsh-tool-subagent', enabled: true },
        { entryId: 'tool-workflow', moduleName: '@deepseek-ai/dsh-tool-workflow', enabled: false },
      ],
    },
  ])

  const merged = await readPluginInventory(rt)
  const byId = new Map(merged.entries.map(entry => [entry.entryId, entry]))
  assert.equal(byId.get('include:tool-web')?.enabled, true)
  assert.equal(byId.get('include:tool-web')?.status, 'preset:standard')
  assert.equal(byId.get('include:tool-subagent')?.enabled, true)
  assert.equal(byId.get('include:tool-subagent')?.status, 'preset:standard')
  assert.equal(byId.get('include:tool-subagent-fork')?.enabled, false)
  assert.equal(byId.get('include:tool-workflow')?.enabled, false)
  assert.equal(rootEntries[0].enabled, false)
  assert.equal(rootEntries[1].enabled, false)

  await rt.load()
  const { items } = await buildTeamCapabilities(rt)
  const webPlugin = items.find(row => row.id === 'dsh:plugin:include:tool-web')
  const forkPlugin = items.find(row => row.id === 'dsh:plugin:include:tool-subagent-fork')
  const workflowPlugin = items.find(row => row.id === 'dsh:plugin:include:tool-workflow')
  assert.equal(webPlugin?.status, 'active')
  assert.equal(webPlugin?.meta?.reasons?.includes('source-disabled'), false)
  assert.equal(forkPlugin?.status, 'disabled')
  assert.ok(forkPlugin?.meta?.reasons?.includes('source-disabled'))
  assert.equal(workflowPlugin?.status, 'disabled')
  assert.ok(workflowPlugin?.meta?.reasons?.includes('source-disabled'))

  installTools(rt)
  const report = await rt.teamTools.find(tool => tool.name === 'list_capabilities').execute({}, { agent })
  assert.match(report, /- tool-web \(include:tool-web\) — enabled \(preset:standard\)/)
  assert.match(report, /- tool-subagent \(include:tool-subagent\) — enabled \(preset:standard\)/)
  assert.match(report, /- tool-subagent-fork \(include:tool-subagent-fork\) — disabled/)
  assert.match(report, /- tool-workflow \(include:tool-workflow\) — disabled/)

  // When pluginInventory.list() already includes snap.agentPresets, compositionInventory() is not called again.
  let compositionCalls = 0
  rt.ctx.get('agentPresets').compositionInventory = async () => {
    compositionCalls += 1
    return []
  }
  const snapWithPresets = {
    entries: rootEntries,
    agentPresets: [
      {
        id: 'standard',
        rows: [
          { entryId: 'tool-web', moduleName: '@deepseek-ai/dsh-tool-web', enabled: 'conditional', fiberPhase: 'active' },
        ],
      },
    ],
  }
  currentSnap = snapWithPresets
  const fromSnap = await readPluginInventory(rt)
  assert.equal(compositionCalls, 0)
  assert.equal(fromSnap.entries.find(entry => entry.entryId === 'include:tool-web')?.enabled, true)
  assert.equal(fromSnap.entries.find(entry => entry.entryId === 'include:tool-web')?.status, 'preset:standard')
})
