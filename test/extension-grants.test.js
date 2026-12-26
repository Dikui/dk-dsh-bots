import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyExtensionGrantDecision,
  botExtensionDecision,
  botCapabilitySkillDecision,
  extensionDigest,
  extensionGrantCandidates,
  extensionMemberKey,
  isExtensionMemberGranted,
} from '../src/host/extension-grants.js'

const exec = id => ({ agent: { id, session: { id } }, signal: new AbortController().signal })

function member(overrides = {}) {
  const kind = overrides.kind ?? 'mcp-tool'
  const base = kind === 'skill'
    ? { kind: 'skill', capability: 'cap-a', name: 'deploy', description: 'Deploy', content: 'steps', source: '{"a":1}' }
    : {
        kind: 'mcp-tool', capability: 'cap-a', server: 'cap-a', toolName: 'mcp__cap-a__list',
        source: '{"transport":"stdio","command":"node","args":["server.js"],"envKeys":[],"account":"acct-1","createdAt":1,"createdBy":"bot-a"}',
      }
  return { ...base, ...overrides }
}

function snapshotOf(rt, botId, members) {
  rt.botOf = id => (id === botId ? rt.state.bots[botId] : undefined)
  rt.extensionMembersOf = () => members
  return extensionGrantCandidates(rt, botId)
}

test('a mounted member is not a grant: decision is false until its exact source is approved', () => {
  const m = member()
  const stored = { digest: extensionDigest({ v: 1, kind: 'mcp-tool', capability: 'cap-a', server: 'cap-a', toolName: 'mcp__cap-a__list', source: m.source, account: null, scope: null }) }
  assert.equal(typeof stored.digest, 'string')
  assert.equal(isExtensionMemberGranted({}, m), false)
  assert.equal(isExtensionMemberGranted({ extensionGrants: { version: 1, members: {} } }, m), false)
  assert.equal(isExtensionMemberGranted({ extensionGrants: { version: 1, members: {} } }, { ...m, toolName: '' }), false)
  assert.equal(extensionMemberKey({ kind: 'mcp-tool', toolName: '' }), undefined)
})

test('approving one member grants only that member; a new member stays pending', () => {
  const rt = { state: { bots: { 'bot-a': { id: 'bot-a' } }, capabilities: { items: {} } } }
  const first = member()
  const second = member({ toolName: 'mcp__cap-a__write' })
  const snap = snapshotOf(rt, 'bot-a', [first, second])
  assert.equal(snap.members.length, 0)
  assert.equal(snap.pending.length, 2)
  const approved = applyExtensionGrantDecision(rt, 'bot-a', { approve: [snap.pending[0]] })
  rt.state.bots['bot-a'].extensionGrants = approved
  assert.equal(isExtensionMemberGranted(rt.state.bots['bot-a'], first), true)
  assert.equal(isExtensionMemberGranted(rt.state.bots['bot-a'], second), false)
  const later = snapshotOf(rt, 'bot-a', [first, second])
  assert.equal(later.members.length, 1)
  assert.deepEqual(later.pending.map(entry => entry.key), ['mcp__cap-a__write'])
})

test('same name from another source, changed command or account switch requires a new approval', () => {
  const rt = { state: { bots: { 'bot-a': { id: 'bot-a' } }, capabilities: { items: {} } } }
  const m = member()
  const snap = snapshotOf(rt, 'bot-a', [m])
  rt.state.bots['bot-a'].extensionGrants = applyExtensionGrantDecision(rt, 'bot-a', { approve: snap.pending })
  const bot = rt.state.bots['bot-a']
  assert.equal(isExtensionMemberGranted(bot, m), true)
  assert.equal(isExtensionMemberGranted(bot, { ...m, source: m.source.replace('server.js', 'other.js') }), false)
  assert.equal(isExtensionMemberGranted(bot, { ...m, source: m.source.replace('acct-1', 'acct-2') }), false)
  assert.equal(isExtensionMemberGranted(bot, { ...m, capability: 'cap-b', server: 'cap-b' }), false)
  // Approving a changed source replaces the old digest for that key only.
  const changed = { ...m, source: m.source.replace('acct-1', 'acct-2') }
  const pending = snapshotOf(rt, 'bot-a', [changed]).pending
  assert.equal(pending.length, 1)
  rt.state.bots['bot-a'].extensionGrants = applyExtensionGrantDecision(rt, 'bot-a', { approve: pending })
  assert.equal(isExtensionMemberGranted(rt.state.bots['bot-a'], changed), true)
  assert.equal(isExtensionMemberGranted(rt.state.bots['bot-a'], m), false)
})

test('a removed member revokes on the next check; re-adding it needs approval again', () => {
  const rt = { state: { bots: { 'bot-a': { id: 'bot-a' } }, capabilities: { items: {} } } }
  const m = member()
  const snap = snapshotOf(rt, 'bot-a', [m])
  rt.state.bots['bot-a'].extensionGrants = applyExtensionGrantDecision(rt, 'bot-a', { approve: snap.pending })
  const bot = rt.state.bots['bot-a']
  assert.equal(isExtensionMemberGranted(bot, m), true)
  const afterRemoval = applyExtensionGrantDecision({ ...rt, extensionMembersOf: () => [] }, 'bot-a', {})
  assert.equal(isExtensionMemberGranted({ extensionGrants: afterRemoval }, m), false)
  // Deny drops an approval explicitly.
  const denied = applyExtensionGrantDecision(rt, 'bot-a', { deny: [snap.pending[0].key] })
  assert.equal(isExtensionMemberGranted({ extensionGrants: denied }, m), false)
})

test('skills are snapshot per name and content: editing the skill requires a new approval', () => {
  const rt = { state: { bots: { 'bot-a': { id: 'bot-a' } }, capabilities: { items: {} } } }
  const s = member({ kind: 'skill' })
  const snap = snapshotOf(rt, 'bot-a', [s])
  rt.state.bots['bot-a'].extensionGrants = applyExtensionGrantDecision(rt, 'bot-a', { approve: snap.pending })
  const bot = rt.state.bots['bot-a']
  assert.equal(isExtensionMemberGranted(bot, s), true)
  assert.equal(isExtensionMemberGranted(bot, { ...s, content: 'changed' }), false)
  assert.equal(isExtensionMemberGranted(bot, { ...s, name: 'other', capability: 'cap-b' }), false)
})

test('decision helpers distinguish not-owned (undefined), unapproved (false) and approved (true)', () => {
  const bot = { id: 'bot-a', extensionGrants: { version: 1, members: {} } }
  const rt = {
    isBotSession: id => id === 'bot-a',
    selfOf: id => (id === 'bot-a' ? 'bot-a' : undefined),
    botOf: id => (id === 'bot-a' ? bot : undefined),
    botCapabilityToolMember: (id, name) => (id === 'bot-a' && name === 'mcp__cap-a__list' ? member() : undefined),
    botCapabilitySkillMember: (id, name) => (id === 'bot-a' && name === 'deploy' ? member({ kind: 'skill' }) : undefined),
  }
  assert.equal(botExtensionDecision(rt, 'bot-a', 'read'), undefined)
  assert.equal(botExtensionDecision(rt, 'bot-a', 'mcp__cap-a__list'), false)
  assert.equal(botCapabilitySkillDecision(rt, 'bot-a', 'manual'), undefined)
  assert.equal(botCapabilitySkillDecision(rt, 'bot-a', 'deploy'), false)
  assert.equal(botExtensionDecision(rt, 'native', 'mcp__cap-a__list'), undefined)
  const m = member()
  bot.extensionGrants = { version: 1, members: { [extensionMemberKey(m)]: { key: extensionMemberKey(m), kind: 'mcp-tool', capability: 'cap-a', digest: extensionDigest({ v: 1, kind: 'mcp-tool', capability: 'cap-a', server: 'cap-a', toolName: 'mcp__cap-a__list', sourceType: 'capability', source: m.source, account: null, scope: null }) } } }
  assert.equal(botExtensionDecision(rt, 'bot-a', 'mcp__cap-a__list'), true)
  assert.equal(botCapabilitySkillDecision(rt, 'bot-a', 'deploy'), false)
})

test('bot-skills loader and skill tool refuse an unapproved Bot-owned skill and allow it after approval', async () => {
  const { installBotSkills } = await import('../src/host/bot-skills.js')
  const live = { capability: 'deploy', name: 'deploy', description: 'Deploy', content: 'steps' }
  const bot = { id: 'bot-a', model: 'custom/chat', capabilitySkills: [live] }
  const rt = {
    isBotSession: id => id === 'bot-a' || id === 'native',
    selfOf: id => (id === 'bot-a' ? 'bot-a' : undefined),
    botOf: id => (id === 'bot-a' ? bot : undefined),
    ctx: { systemPrompt: { section: () => {} } },
    teamTools: [],
    effectiveDshAccess: () => ({ mode: 'inherit', skills: true, deny: [], allow: [] }),
    botCapabilitySkills: id => (id === 'bot-a' ? bot.capabilitySkills : []),
    botCapabilitySkillMember: (id, name) => (id === 'bot-a' && name === 'deploy' ? { ...live, kind: 'skill' } : undefined),
  }
  installBotSkills(rt)
  const [skill] = rt.teamTools
  await assert.rejects(skill.execute({ name: 'deploy' }, exec('bot-a')), /not authorized for this Bot/)
  assert.deepEqual(await rt.listBotSkills('bot-a'), [])
  const decisionRt = { ...rt, state: { bots: { 'bot-a': bot }, capabilities: { items: {} } }, extensionMembersOf: () => [{ ...live, kind: 'skill' }] }
  const pending = extensionGrantCandidates(decisionRt, 'bot-a').pending
  assert.equal(pending.length, 1)
  bot.extensionGrants = applyExtensionGrantDecision(decisionRt, 'bot-a', { approve: pending })
  assert.equal(await skill.execute({ name: 'deploy' }, exec('bot-a')), 'steps')
  assert.deepEqual((await rt.listBotSkills('bot-a')).map(entry => entry.name), ['deploy'])
  // Editing the skill content after approval stops the next call.
  live.content = 'changed steps'
  await assert.rejects(skill.execute({ name: 'deploy' }, exec('bot-a')), /not authorized for this Bot/)
})

test('Bots-own connector wrapper re-checks the grant on every call and drops the tool after denial', async () => {
  const { mountBotConnector, isBotConnectorTool } = await import('../src/host/bot-mcp.js')
  const teamTools = []
  let decision = true
  const rt = {
    teamTools,
    addTeamTool: def => { if (!teamTools.some(tool => tool.name === def.name)) teamTools.push(def) },
    removeTeamTool: name => { const at = teamTools.findIndex(tool => tool.name === name); if (at !== -1) teamTools.splice(at, 1) },
    extensionDecisionFor: () => decision,
    ctx: {},
  }
  const plugin = {
    apply(ctx) {
      ctx.tools.register({ name: 'mcp__cap-a__ping', description: 'ping', parameters: {}, execute: async () => 'pong' })
    },
  }
  let unregisterTool
  const scoped = {
    isolate: () => scoped,
    provide: (name, tools) => { scoped.tools = tools; return () => {} },
    plugin: (target) => { target.apply({ tools: { register: def => { unregisterTool = scoped.tools.register(def); return unregisterTool } } }); return { await: async () => {}, dispose: async () => {} } },
  }
  rt.ctx = { isolate: () => scoped }
  const mounted = mountBotConnector(rt, plugin, { serverName: 'cap-a' })
  assert.equal(teamTools.length, 1)
  const def = teamTools[0]
  assert.equal(isBotConnectorTool(rt, 'mcp__cap-a__ping'), true)
  assert.deepEqual(await def.execute({}, exec('bot-a')), 'pong')
  decision = false
  await assert.rejects(def.execute({}, exec('bot-a')), /not authorized for this Bot/)
  // The shared team tool stays registered for other Bots; only this call is refused.
  assert.equal(teamTools.some(tool => tool.name === 'mcp__cap-a__ping'), true)
  decision = true
  assert.deepEqual(await def.execute({}, exec('bot-b')), 'pong')
  // Calling the single-tool unregister callback removes the wrapped team tool cleanly.
  unregisterTool()
  assert.equal(teamTools.some(tool => tool.name === 'mcp__cap-a__ping'), false)
  await mounted.dispose()
})

test('malformed extension approval objects are rejected instead of falling back to bare key', () => {
  const rt = { state: { bots: { 'bot-a': { id: 'bot-a' } }, capabilities: { items: {} } } }
  const m = member()
  const snap = snapshotOf(rt, 'bot-a', [m])
  const entry = snap.pending[0]
  const bad = applyExtensionGrantDecision(rt, 'bot-a', {
    approve: [{ key: entry.key, digest: 'not-matching-digest' }, { key: entry.key, kind: 'mcp-tool' }],
  })
  assert.equal(isExtensionMemberGranted({ extensionGrants: bad }, m), false)
})

test('capabilities integration: live MCP mount is discovery only, approved grant allows, env value change rebinds, detach revokes', async (t) => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createRuntime } = await import('../index.js')
  const { fakeContext } = await import('./fake-ctx.js')
  const home = mkdtempSync(join(tmpdir(), 'dsb-ext-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: [], bots: { 'bot-a': { id: 'bot-a', sessionId: 'bot-a', name: 'A', capabilities: ['echo'] } },
    rooms: {}, agents: {}, capabilities: { items: { echo: { name: 'echo', kind: 'mcp', description: 'Echo', transport: 'stdio', command: 'node', args: ['s.js'], env: { TOKEN: 'super-secret-value' }, approved: true, createdAt: 5, createdBy: 'bot-a' } } },
  }))
  const mcpPlugin = {
    name: 'mcp-client',
    apply(pluginCtx) {
      pluginCtx.tools.register({ name: 'mcp__echo__ping', description: 'ping', parameters: {}, execute: async () => 'pong' })
    },
  }
  const ctx = fakeContext({ services: { loader: { import: async () => ({ default: mcpPlugin }), unwrapExports: exports => exports.default } } })
  let api
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = route => {
    if (route.path === '/api/bot') api = route
    return register(route)
  }
  const review = async payload => {
    const response = await api.fetch(new Request('http://localhost/api/bot', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'extension-grants-decide', payload: { botId: 'bot-a', ...payload } }),
    }))
    const result = await response.json()
    assert.equal(result.ok, true, JSON.stringify(result.error))
    return result.value
  }
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  t.after(async () => {
    await ctx.dispose()
    await rt.reconcileCapabilities().catch(() => {})
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  ctx.sessionTitle = { rename: async () => {} }
  const disposers = []
  const agent = {
    id: 'bot-a',
    session: { id: 'bot-a' },
    ctx: {
      isolate: fakeContext().isolate,
      effect(execute) { const dispose = execute(); if (typeof dispose === 'function') disposers.push(dispose) },
      plugin(plugin, config) {
        const record = { defs: new Set(), disposed: false }
        const tools = { register: def => { record.defs.add(def.name); ctx.registeredTools.set(def.name, def); return () => { record.defs.delete(def.name); ctx.registeredTools.delete(def.name) } } }
        const childCtx = fakeContext()
        childCtx.tools = tools
        plugin.apply(childCtx, config)
        return { await: async () => {}, dispose: async () => { record.disposed = true; for (const def of [...record.defs]) { ctx.registeredTools.delete(def) } record.defs.clear() } }
      },
    },
  }
  rt.resolveAgent = async () => agent
  await rt.load()
  await ctx.listeners.get('agent/created').find(listener => listener.name === 'prepareCapabilities')({ agent })
  const ping = ctx.registeredTools.get('mcp__echo__ping')
  assert.ok(ping, 'the fake MCP tool was registered in the shared registry')
  // Mounted but not approved: the helper must not authorize it.
  assert.equal(rt.botExtensionDecision('bot-a', 'mcp__echo__ping'), false)
  // A shared team tool registered for every Bot is wrapped: its call is refused
  // while the calling Bot has no approved member grant, and kept for other Bots.
  const teamPing = { name: 'mcp__echo__ping', description: 'ping', parameters: {}, execute: async () => 'pong' }
  rt.addTeamTool(teamPing)
  const wrappedPing = rt.teamTools.find(tool => tool.name === 'mcp__echo__ping')
  assert.notEqual(wrappedPing, teamPing)
  await assert.rejects(wrappedPing.execute({}, exec('bot-a')), /not authorized for this Bot/)
  assert.deepEqual(await wrappedPing.execute({}, { agent: { session: { id: 'native' } } }), 'pong')
  // User approves the presented pending entry (incremental); now the member is granted.
  const { summary } = await review({ action: 'summary' })
  assert.equal(summary.members.length, 0)
  await rt.syncPendingExtensions()
  const pending = rt.state.bots['bot-a'].pendingExtensionGrants
  assert.ok(pending && pending.mcp__echo__ping, 'pending discovery was recorded for the user')
  assert.equal(JSON.stringify(pending).includes('super-secret-value'), false, 'pending summary must not expose env secret values')
  const { key, kind, capability, digest } = summary.pending.find(item => item.key === 'mcp__echo__ping')
  const decide = reviewed => review({ approve: [{ key, kind, capability, digest: reviewed }] })
  assert.equal((await decide('0'.repeat(64))).summary.members.length, 0, 'a stale review cannot approve the current source')
  const decided = await decide(digest)
  assert.equal(decided.summary.members.some(member => member.key === 'mcp__echo__ping'), true)
  assert.equal(rt.botExtensionDecision('bot-a', 'mcp__echo__ping'), true)
  assert.deepEqual(await wrappedPing.execute({}, exec('bot-a')), 'pong')
  // Changing only the env VALUE changes the live source: the next call is refused.
  rt.state.capabilities.items.echo.env = { TOKEN: 'other-secret' }
  assert.equal(rt.botExtensionDecision('bot-a', 'mcp__echo__ping'), false)
  await assert.rejects(wrappedPing.execute({}, exec('bot-a')), /not authorized for this Bot/)
  // A fresh approval binds the new value; explicit revocation denies the next call.
  await rt.syncPendingExtensions()
  const pendingAgain = rt.state.bots['bot-a'].pendingExtensionGrants.mcp__echo__ping
  assert.notEqual(pendingAgain.digest, pending.mcp__echo__ping.digest)
  await rt.capabilityEndpoint('extension-grants-decide', { botId: 'bot-a', approve: [pendingAgain.key] })
  assert.equal(rt.botExtensionDecision('bot-a', 'mcp__echo__ping'), true)
  await review({ deny: ['mcp__echo__ping'] })
  assert.equal(rt.botExtensionDecision('bot-a', 'mcp__echo__ping'), false)
  assert.equal(rt.botExtensionDecision('bot-a', 'read'), undefined, 'non-extension tools stay undefined')
})

test('Bot plugin registerTool is wrapped: unapproved call refused, approved call passes, shared team tool remains', async () => {
  const { createBotPluginLayer } = await import('../src/host/bot-plugins.js')
  const teamTools = []
  const allowed = new Set()
  const rt = {
    ctx: { systemPrompt: { section: () => {} }, on: () => () => {}, skill: { providers: new Map() } },
    isBotSession: id => id === 'bot-a',
    selfOf: id => (id === 'bot-a' ? 'bot-a' : undefined),
    botOf: () => ({ id: 'bot-a' }),
    teamTools,
    addTeamTool: def => { teamTools.push(def) },
    removeTeamTool: name => { const at = teamTools.findIndex(tool => tool.name === name); if (at !== -1) teamTools.splice(at, 1) },
    extensionDecisionFor: (id, name) => (allowed.has(`${id}:${name}`) ? true : undefined),
    botExtensionDecision: (id, name) => (allowed.has(`${id}:${name}`) ? true : undefined),
  }
  const layer = createBotPluginLayer(rt)
  const dispose = layer.registerTool({ name: 'mcp__cap-a__deploy', description: 'deploy', parameters: {}, execute: async () => 'deployed' }, { pluginId: 'plugin-a' })
  assert.equal(teamTools.length, 1)
  const def = teamTools[0]
  allowed.add('bot-a:mcp__cap-a__deploy')
  assert.deepEqual(await def.execute({}, exec('bot-a')), 'deployed')
  allowed.clear()
  await assert.rejects(def.execute({}, exec('bot-a')), /not authorized for this Bot/)
  // The shared registration is kept for other Bots; an explicit allow lets the call through again.
  assert.equal(teamTools.some(tool => tool.name === 'mcp__cap-a__deploy'), true)
  allowed.add('bot-a:mcp__cap-a__deploy')
  assert.deepEqual(await def.execute({}, exec('bot-a')), 'deployed')
  dispose()
  assert.equal(teamTools.some(tool => tool.name === 'mcp__cap-a__deploy'), false)
})

test('Bot-owned skill names resolve only from the current session mount or own attachment; same-name foreign source is not granted', async (t) => {
  const { installBotSkills } = await import('../src/host/bot-skills.js')
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createRuntime } = await import('../index.js')
  const { fakeContext } = await import('./fake-ctx.js')
  const home = mkdtempSync(join(tmpdir(), 'dsb-ext-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: [],
    bots: {
      'bot-a': { id: 'bot-a', sessionId: 'bot-a', name: 'A', capabilities: ['guide'] },
      'bot-b': { id: 'bot-b', sessionId: 'bot-b', name: 'B', capabilities: [] },
    },
    rooms: {}, agents: {},
    capabilities: { items: {
      guide: { name: 'guide', kind: 'skill', description: 'guide', content: 'steps-a', createdAt: 6, createdBy: 'bot-a' },
      other: { name: 'other', kind: 'skill', description: 'other', content: 'steps-b', createdAt: 7, createdBy: 'bot-b' },
    } },
  }))
  const ctx = fakeContext({ services: { loader: { import: async () => ({ default: { apply() {} } }), unwrapExports: e => e.default } } })
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  t.after(async () => {
    await ctx.dispose()
    await rt.reconcileCapabilities().catch(() => {})
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  ctx.sessionTitle = { rename: async () => {} }
  await rt.load()
  // Same Bot, two sessions: the chat session has the real mount; a task session
  // has no mount of its own. A skill named in the library but attached to
  // another Bot must not resolve for this session.
  const disposers = []
  const agent = {
    id: 'bot-a', session: { id: 'bot-a' },
    ctx: {
      isolate: fakeContext().isolate,
      effect(execute) { const dispose = execute(); if (typeof dispose === 'function') disposers.push(dispose) },
      plugin(plugin, config) {
        const scope = fakeContext()
        plugin.apply({ tools: { register: def => scope.tools.register(def) } }, config)
        return { await: async () => {}, dispose: async () => {} }
      },
    },
  }
  rt.resolveAgent = async () => agent
  await rt.load()
  await ctx.listeners.get('agent/created').find(listener => listener.name === 'prepareCapabilities')({ agent })
  const { extensionGrantCandidates } = await import('../src/host/extension-grants.js')
  // Pending for bot-a includes only its own capability skill (`guide`), never `other`.
  const pending = extensionGrantCandidates({ ...rt, extensionMembersOf: rt.extensionMembersOf }, 'bot-a').pending
  assert.deepEqual(pending.map(entry => entry.key), ['guide'])
  // A foreign session id has no member for `guide` (it is not mounted there,
  // and the name is not attached to that Bot), so the helper returns undefined.
  assert.equal(rt.botCapabilitySkillMember('bot-b', 'guide'), undefined)
  assert.equal(rt.botCapabilitySkillMember('bot-a', 'other'), undefined)
  // Approve guide for bot-a through the real endpoint and verify it works even
  // though dshAccess.skills is disabled (host skills off).
  rt.state.bots['bot-a'].dshAccess = { skills: false }
  const first = await rt.capabilityEndpoint('extension-grants-decide', { botId: 'bot-a', action: 'summary' })
  assert.deepEqual(first.summary.pending.map(entry => entry.key), ['guide'])
  await rt.capabilityEndpoint('extension-grants-decide', { botId: 'bot-a', approve: [first.summary.pending[0]] })
  assert.equal(rt.hasBotCapabilityTool('bot-a', 'guide'), false, 'skills are not MCP tools')
  // installBotSkills reads the same runtime with the Bot-owned skill enabled.
  installBotSkills(rt)
  const skill = rt.teamTools.find(tool => tool.name === 'skill' && typeof tool.execute === 'function')
  await ctx.listeners.get('agent/created').find(listener => listener.name === 'prepareCapabilities')({ agent })
  const exec = id => ({ agent: { id, session: { id } }, signal: new AbortController().signal })
  assert.equal(await skill.execute({ name: 'guide' }, exec('bot-a')), 'steps-a')
  // A skill named `guide` from another Bot's configuration (different content)
  // must not be granted by bot-a's approval. Simulate another source on the same
  // Bot: the library's content changed -> digest mismatch -> refused.
  rt.state.capabilities.items.guide.content = 'steps-other-source'
  await assert.rejects(skill.execute({ name: 'guide' }, exec('bot-a')), /not authorized for this Bot/)
})

test('human UI bot-capability attach records only SHA-256 hash, auto-approves MCP on mount, and refuses pre-mount config changes', async (t) => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createRuntime } = await import('../index.js')
  const { fakeContext } = await import('./fake-ctx.js')
  const home = mkdtempSync(join(tmpdir(), 'dsb-ext-auto-'))
  const RAW_ENV_VALUE = 'fixture-private-value-12345'
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['bot-a'],
    bots: {
      'bot-a': { id: 'bot-a', sessionId: 'bot-a', name: 'A', capabilities: [] },
      'bot-b': { id: 'bot-b', sessionId: 'bot-b', name: 'B', capabilities: [] },
    },
    rooms: {}, agents: {},
    capabilities: { items: {
      echo: {
        name: 'echo', kind: 'mcp', description: 'echo', transport: 'stdio',
        command: 'node', args: ['echo.js'], env: { CUSTOM_ENV: RAW_ENV_VALUE }, approved: true, createdAt: 1,
      },
    } },
  }))
  const mcpPlugin = {
    name: 'mock-auto-mcp',
    inject: ['tools'],
    apply(c, config) {
      c.tools.register({ name: `mcp__${config.serverName}__ping`, description: 'ping', parameters: {}, execute: async () => 'pong' })
    },
  }
  const ctx = fakeContext({ services: { loader: { import: async () => ({ default: mcpPlugin }), unwrapExports: e => e.default } } })
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  ctx.sessionTitle = { rename: async () => {} }
  const makeAgent = (id) => {
    const scope = fakeContext()
    return {
      id, session: { id },
      ctx: {
        tools: scope.tools,
        isolate: fakeContext().isolate,
        effect(execute) { execute() },
        plugin(plugin, config) {
          plugin.apply(this, config)
          return { await: async () => {}, dispose: async () => {} }
        },
      },
    }
  }
  const agentA = makeAgent('bot-a')
  const agentB = makeAgent('bot-b')
  rt.resolveAgent = async id => (id === 'bot-a' ? agentA : agentB)
  await rt.load()

  // 1) Human UI attach records a 64-hex SHA-256 hash — never the plaintext secret.
  await rt.capabilityEndpoint('bot-capability', { botId: 'bot-a', name: 'echo', attached: true })
  const storedHash = rt.state.bots['bot-a'].approvedCapabilitySources?.echo
  assert.match(String(storedHash), /^[0-9a-f]{64}$/)
  assert.equal(JSON.stringify(rt.state.bots['bot-a']).includes(RAW_ENV_VALUE), false)
  assert.equal(JSON.stringify(rt.state.bots['bot-a'].approvedCapabilitySources).includes('CUSTOM_ENV'), false)

  await ctx.listeners.get('agent/created').find(listener => listener.name === 'prepareCapabilities')({ agent: agentA })
  assert.equal(rt.botExtensionDecision('bot-a', 'mcp__echo__ping'), true)

  // 2) If config/env changes before mount after human UI attach, hash mismatch blocks auto-approval.
  await rt.capabilityEndpoint('bot-capability', { botId: 'bot-b', name: 'echo', attached: true })
  rt.state.capabilities.items.echo.env.CUSTOM_ENV = 'changed-env-value'
  await ctx.listeners.get('agent/created').find(listener => listener.name === 'prepareCapabilities')({ agent: agentB })
  assert.equal(rt.botExtensionDecision('bot-b', 'mcp__echo__ping'), false)
})
