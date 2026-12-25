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
import { inspectBotDshCapabilities, isLiveDshCapability, normalizeDshAccess, readBotToolDefs } from '../src/host/bot-access-policy.js'
import { buildTeamCapabilities } from '../src/host/team-capabilities.js'
import { teamAvailabilityRoutes } from '../src/host/team-availability.js'
import { install as installCapabilities } from '../src/host/capabilities.js'
import { install as installStore } from '../src/host/store.js'
import { install as installTools, output } from '../src/host/tools.js'

async function setup(t, { beforeAcquire } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'bots-preset-'))
  const statePath = join(home, 'state.json')
  const agent = { id: 'b', session: { id: 'b', header: { agentPreset: 'standard' } } }
  const bot = { id: 'b', sessionId: 'b', name: 'Bot', role: 'Helper', model: 'deepseek/v4', createdAt: 1,
    dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] } }
  writeFileSync(statePath, JSON.stringify({ version: 1, mainBotIds: ['b'], bots: { b: bot }, capabilities: { items: {} } }))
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
  return { rt, register, agent, preset, tools: ctx.get('tools') }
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
