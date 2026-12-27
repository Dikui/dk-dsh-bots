import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { canBotEditCapability, capabilityEditBlocker, capabilityUsedByOthers, expandCapabilityNames, validateCapabilityName } from '../src/host/capabilities.js'
import { extensionSourceDigest, mcpSourceOf } from '../src/host/extension-grants.js'
import { fakeContext } from './fake-ctx.js'

let rt

const makeHome = state => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-capabilities-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  return home
}
const team = () => ({
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', sessionId: 'chief', name: 'Chief', capabilities: [], createdAt: 1 },
    worker: { id: 'worker', sessionId: 'worker', name: 'Worker', capabilities: [], createdAt: 2 },
    helper: { id: 'helper', sessionId: 'helper', name: 'Helper', capabilities: [], createdAt: 3 },
  },
  rooms: { room: { id: 'room', members: ['chief'], sessions: { chief: 'room-chief' }, admin: 'chief', mode: 'everyone' } },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  revision: 1,
})
const mcp = (name, command = 'node') => ({ name, kind: 'mcp', description: 'Echo service', transport: 'stdio', command, args: [], env: {} })
const created = env => env.ctx.listeners.get('agent/created').find(listener => listener.name === 'prepareCapabilities')

function testAgent(id, mounts, skillsBySession, { awaitMount = async () => {} } = {}) {
  const disposers = []
  skillsBySession.set(id, true)
  const agentCtx = {
    isolate: fakeContext().isolate,
    effect(execute) {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    plugin(plugin, config) {
      const record = { plugin, config, sessionId: id, disposed: false }
      mounts.push(record)
      assert.ok(!plugin.inject?.includes('skills'), 'no capability skill may enter the native registry')
      if (plugin.inject?.includes('tools')) plugin.apply(this, config)
      return {
        await: () => awaitMount(record),
        dispose: () => { record.disposed = true; record.cleanup?.() },
      }
    },
    dispose() { for (const dispose of disposers.reverse()) dispose() },
  }
  return { id, session: { id }, ctx: agentCtx }
}

async function setup({ state = team(), secret, beforeLoad } = {}) {
  const home = makeHome(state)
  if (secret) writeFileSync(join(home, 'secrets.json'), JSON.stringify({ secrets: [secret] }))
  const mounts = []
  const skills = new Map()
  skills.get = id => skills.has(id) ? new Map(rt.botCapabilitySkills(id).map(entry => [entry.name, entry])) : undefined
  const mcpPlugin = { name: 'mcp-client', apply() {} }
  const loader = { import: async () => ({ default: mcpPlugin }), unwrapExports: exports => exports.default }
  const ctx = fakeContext({ services: { loader } })
  rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  ctx.sessionTitle = { rename: async () => {} }
  rt.resolveAgent = async sessionId => ({ session: { id: sessionId } })
  beforeLoad?.({ ctx, rt, mounts, skills, mcpPlugin })
  await rt.load()
  return {
    home,
    ctx,
    rt,
    mounts,
    skills,
    mcpPlugin,
    async dispose() {
      await ctx.dispose()
      await rt.scheduleCapabilitiesReconcile()
      await new Promise(resolve => setImmediate(resolve))
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

test('capability names use the MCP and skill validator intersection', () => {
  assert.equal(validateCapabilityName('a'), 'a')
  assert.equal(validateCapabilityName('web-search-1'), 'web-search-1')
  for (const name of ['github', 'with_underscore', 'with--dash', '1tool', 'A', 'a'.repeat(33)]) assert.throws(() => validateCapabilityName(name))
})

test('capability holders protect library entries and non-Main Bots cannot change another Bot attachments', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt } = env
  await rt.capabilitySave(mcp('shared'), { botId: 'worker' })
  await rt.changeCapabilityAttachment('attach', { name: 'shared' }, 'chief')
  await assert.rejects(rt.capabilityDelete('shared', { botId: 'worker' }), /Another Bot uses/)
  rt.state.bots.worker.capabilities = ['shared']
  rt.dropOrphanCapabilities(rt.state.bots.worker)
  assert.ok(rt.state.capabilities.items.shared)
  rt.state.bots.worker.capabilities = []
  rt.state.bots.helper.private = true
  // Legacy `private: true` no longer blocks a Main Bot from changing attachment.
  const res = await rt.changeCapabilityAttachment('attach', { name: 'shared', bot: 'Helper' }, 'chief')
  assert.equal(res.attached, true)
  await assert.rejects(rt.changeCapabilityAttachment('attach', { name: 'shared', bot: 'Chief' }, 'worker'), /Only a Main Bot/)
})

test('expandCapabilityNames accepts only MCP and skill items', () => {
  const items = { server: { kind: 'mcp' }, guide: { kind: 'skill' }, legacy: { kind: 'pack', items: ['server'] } }
  assert.deepEqual(expandCapabilityNames(['server', 'guide'], items), new Set(['server', 'guide']))
  assert.throws(() => expandCapabilityNames(['missing'], items), /No capability/)
  assert.throws(() => expandCapabilityNames(['legacy'], items), /unknown kind/)
})

test('status cache follows install, approval, config edits, detach and removal', async t => {
  const env = await setup({ beforeLoad({ rt, mounts, skills }) {
    const agents = new Map()
    rt.resolveAgent = async id => {
      if (!agents.has(id)) agents.set(id, testAgent(id, mounts, skills))
      return agents.get(id)
    }
  } })
  t.after(() => env.dispose())
  const { rt } = env
  const view = () => rt.capabilityStatusesView()
  const empty = view()
  assert.equal(view(), empty)
  await rt.capabilitySave(mcp('echo'), { botId: 'chief' })
  await rt.capabilityEndpoint('bot-capability', { botId: 'chief', name: 'echo', attached: true })
  await rt.reconcileCapabilities()
  assert.equal(view().chief.echo.state, 'needs-approval')
  const blocked = view()
  assert.equal(view(), blocked)
  await rt.capabilityEndpoint('capability-approve', { name: 'echo' })
  await rt.reconcileCapabilities()
  assert.equal(view().chief.echo.state, 'ready')
  await rt.capabilitySave(mcp('echo', 'changed-command'), { botId: 'chief' })
  await rt.reconcileCapabilities()
  assert.equal(view().chief.echo.state, 'needs-approval')
  rt.state.bots.chief.capabilities = []
  assert.deepEqual(view().chief, {})
  rt.state.bots.chief.capabilities = ['echo']
  assert.equal(view().chief.echo.state, 'needs-approval')
  await rt.capabilityDelete('echo', { ui: true })
  assert.deepEqual(view().chief, {})
  const removed = view()
  await assert.rejects(rt.capabilityDelete('missing', { ui: true }), /No capability/)
  assert.equal(view(), removed)
  delete rt.state.bots.worker
  assert.equal(view().worker, undefined)
})

for (const operation of ['install', 'approve', 'removal']) test(`cached status updates after ${operation}`, async t => {
  const state = team()
  state.capabilities = { items: { echo: { ...mcp('echo'), approved: operation !== 'approve' } } }
  state.bots.chief.capabilities = ['echo']
  const env = await setup({ state })
  t.after(() => env.dispose())
  const agent = testAgent('chief', env.mounts, env.skills)
  if (operation !== 'install') await created(env)({ agent })
  const before = env.rt.capabilityStatusesView()
  assert.equal(env.rt.capabilityStatusesView(), before)
  if (operation === 'install') {
    assert.deepEqual(before.chief, {})
    await created(env)({ agent })
    assert.equal(env.rt.capabilityStatusesView().chief.echo.state, 'ready')
  } else if (operation === 'approve') {
    assert.equal(before.chief.echo.state, 'needs-approval')
    await env.rt.capabilityEndpoint('capability-approve', { name: 'echo' })
    await env.rt.reconcileCapabilities()
    assert.equal(env.rt.capabilityStatusesView().chief.echo.state, 'ready')
  } else {
    await env.rt.capabilityDelete('echo', { ui: true })
    assert.deepEqual(env.rt.capabilityStatusesView().chief, {})
  }
})

test('status cache clears on Agent disposal and store replacement', async t => {
  const state = team()
  state.capabilities = { items: { echo: { ...mcp('echo'), approved: true } } }
  state.bots.chief.capabilities = ['echo']
  const env = await setup({ state })
  t.after(() => env.dispose())
  const agent = testAgent('chief', env.mounts, env.skills)
  await created(env)({ agent })
  assert.equal(env.rt.capabilityStatusesView().chief.echo.state, 'ready')
  agent.ctx.dispose()
  assert.deepEqual(env.rt.capabilityStatusesView().chief, {})
  env.rt.state.bots = {}
  assert.deepEqual(env.rt.capabilityStatusesView(), {})
})

test('state migration adds an empty library and Bot attachment lists', async t => {
  const old = team()
  delete old.capabilities
  for (const bot of Object.values(old.bots)) delete bot.capabilities
  const env = await setup({ state: old })
  t.after(() => env.dispose())
  await env.rt.load()
  assert.deepEqual(env.rt.state.capabilities, { items: {} })
  assert.deepEqual(env.rt.state.bots.chief.capabilities, [])
  const saved = JSON.parse(await (await import('node:fs/promises')).readFile(join(env.home, 'state.json'), 'utf8'))
  assert.deepEqual(saved.capabilities, { items: {} })
  assert.deepEqual(saved.bots.chief.capabilities, [])
})

test('Bot saves enforce approval and ownership, and deletion cascades', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt } = env
  const { state } = rt
  const created = await rt.capabilitySave(mcp('echo'), { botId: 'worker' })
  assert.equal(created.approved, false)
  const description = await rt.capabilitySave({ ...mcp('echo'), description: 'Updated' }, { botId: 'worker' })
  assert.equal(description.approved, false)
  await rt.capabilityEndpoint('capability-approve', { name: 'echo' })
  const approved = await rt.capabilitySave({ ...mcp('echo'), description: 'Another description' }, { botId: 'worker' })
  assert.equal(approved.approved, true)
  const changed = await rt.capabilitySave(mcp('echo', 'node-new'), { botId: 'worker' })
  assert.equal(changed.approved, false)
  await assert.rejects(
    rt.capabilitySave({ name: 'echo', kind: 'skill', description: 'Other kind', content: 'Instructions' }, { botId: 'worker' }),
    error => error.message === 'A capability cannot change its kind. Delete it and save a new one.',
  )
  await assert.rejects(rt.capabilitySave(mcp('echo'), { botId: 'helper' }), /creator or a Main Bot/)
  await assert.rejects(rt.capabilityDelete('echo', { botId: 'helper' }), /creator or a Main Bot/)
  await rt.capabilitySave({ name: 'guide', kind: 'skill', description: 'Guide', content: 'Do the work.' }, { botId: 'worker' })
  state.bots.worker.capabilities = ['echo', 'guide']
  await rt.capabilityDelete('echo', { botId: 'worker' })
  assert.equal(state.capabilities.items.echo, undefined)
  assert.deepEqual(state.bots.worker.capabilities, ['guide'])
})

test('capability Bot tools refuse DSH Agent sessions', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const list = env.rt.teamTools.find(d => d.name === 'list_capabilities')
  assert.ok(list)
  assert.match(await list.execute({}, { agent: { id: 'outside' } }), /Only Bots on the team/)
})

test('capability tool descriptions and attach results explain approval', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const parameters = env.rt.teamTools.find(d => d.name === 'save_capability').parameters.properties
  assert.deepEqual(
    Object.fromEntries(['transport', 'command', 'args', 'env', 'url', 'headers', 'content'].map(name => [name, parameters[name].description])),
    {
      transport: 'How to reach an MCP server: a local command or an HTTP URL',
      command: 'Program that starts a local MCP server',
      args: 'Arguments for command; write $DSH_SECRET_<NAME> or a one-time secret-ref:<32hex> handle instead of a raw key',
      env: 'Environment variables for command; write $DSH_SECRET_<NAME> or a one-time secret-ref:<32hex> handle to insert a secret instead of the value',
      url: 'MCP server URL; write $DSH_SECRET_<NAME> or a one-time secret-ref:<32hex> handle in the path or query to insert a secret, URL-encoded. Prefer headers for keys',
      headers: 'HTTP headers; write $DSH_SECRET_<NAME> or a one-time secret-ref:<32hex> handle to insert a secret instead of the value',
      content: 'Skill instructions',
    },
  )
  await env.rt.capabilitySave(mcp('blocked'), { botId: 'worker' })
  // Attaching an unapproved local stdio MCP goes through a single unified proposal card.
  const attached = await env.rt.teamTools.find(d => d.name === 'attach_capability').execute(
    { name: 'blocked' },
    { agent: { id: 'worker' } },
  )
  assert.match(attached, /awaiting user approval/i)
  const card = (env.rt.state.configProposals?.worker ?? []).find(p => p.status === 'pending')
  assert.ok(card)
  assert.equal(card.accessItems[0].capability, 'shared:mcp:blocked')
  assert.match(card.accessItems[0].scope, /approves local stdio MCP/)
})

test('a deleted Bot drops only a pending local MCP it alone asked for', async t => {
  const env = await setup({
    beforeLoad: ({ ctx }) => { ctx.workspaceRegistry = { archiveSession: async () => {} } },
  })
  t.after(() => env.dispose())
  const { rt } = env
  const { items } = rt.state.capabilities
  // A local MCP the Bot asked for and nobody approved has no requester left.
  await rt.capabilitySave(mcp('pending-mine'), { botId: 'worker' })
  // Everything else stays: an approved one it asked for, a pending one the Main
  // Bot asked for, one the user saved in settings, and a skill.
  await rt.capabilitySave(mcp('approved-mine'), { botId: 'worker' })
  await rt.capabilityEndpoint('capability-approve', { name: 'approved-mine' })
  await rt.capabilitySave(mcp('pending-chief'), { botId: 'chief' })
  await rt.capabilitySave(mcp('shared'), { ui: true })
  await rt.capabilitySave({ name: 'guide', kind: 'skill', description: 'Guide', content: 'Do the work.' }, { botId: 'worker' })
  rt.state.bots.worker.capabilities = ['pending-mine', 'approved-mine', 'pending-chief', 'shared', 'guide']
  await rt.deleteBot('worker')
  assert.equal(items['pending-mine'], undefined)
  assert.deepEqual(
    Object.keys(items).sort(),
    ['approved-mine', 'guide', 'pending-chief', 'shared'],
  )
  // The kept pending request can still be approved.
  await rt.capabilityEndpoint('capability-approve', { name: 'pending-chief' })
  assert.equal(items['pending-chief'].approved, true)
  const saved = JSON.parse(await (await import('node:fs/promises')).readFile(join(env.home, 'state.json'), 'utf8'))
  assert.equal(saved.capabilities.items['pending-mine'], undefined)
})

test('store adopt auto-migrates legacy packs, verified-work, bot.packs, and bot.capabilityDeny', async t => {
  const legacy = team()
  legacy.capabilities = {
    disabledNames: ['verified-work', 'custom-pack', 'echo'],
    items: {
      guide: { name: 'guide', kind: 'skill', description: 'Guide', content: 'Do it.', createdBy: null, createdAt: 1, updatedAt: 1 },
      echo: { ...mcp('echo'), approved: true, createdBy: null, createdAt: 1, updatedAt: 1 },
      'custom-pack': { name: 'custom-pack', kind: 'pack', description: 'Custom', items: ['guide', 'echo'], createdBy: null, createdAt: 1, updatedAt: 1 },
    },
  }
  legacy.bots.chief.capabilities = ['verified-work']
  legacy.bots.chief.packs = ['custom-pack']
  legacy.bots.chief.capabilityDeny = ['echo', 'blast-radius']
  const env = await setup({ state: legacy })
  t.after(() => env.dispose())
  await env.rt.load()
  assert.equal(env.rt.state.capabilities.items['custom-pack'], undefined)
  assert.deepEqual(env.rt.state.capabilities.disabledNames, ['echo'])
  assert.equal(Object.hasOwn(env.rt.state.bots.chief, 'packs'), false)
  assert.equal(Object.hasOwn(env.rt.state.bots.chief, 'capabilityDeny'), false)
  assert.equal(env.rt.state.bots.chief.capabilities.includes('verified-work'), false)
  assert.equal(env.rt.state.bots.chief.capabilities.includes('custom-pack'), false)
  assert.equal(env.rt.state.bots.chief.capabilities.includes('echo'), false)
  assert.equal(env.rt.state.bots.chief.capabilities.includes('blast-radius'), false)
  assert.equal(env.rt.state.bots.chief.capabilities.includes('guide'), true)
  assert.equal(env.rt.state.bots.chief.capabilities.includes('test-first'), true)
  assert.equal(env.rt.state.bots.chief.capabilities.includes('prove-it-works'), true)
})

test('read-only secret reload does not requeue capability reconciliation', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  await env.rt.loadSecrets()
  await env.rt.scheduleCapabilitiesReconcile()
  env.rt.readOnly = () => 'The Bot team is open in another dsh.'
  let loads = 0
  const loadSecrets = env.rt.loadSecrets
  env.rt.loadSecrets = async () => {
    loads += 1
    return loadSecrets()
  }
  await env.rt.reconcileCapabilities()
  assert.equal(loads, 1)
})

test('startup and empty-to-nonempty attachments track existing Bot Agents', async t => {
  const state = team()
  state.capabilities = { items: { echo: { ...mcp('echo'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 } } }
  state.bots.chief.capabilities = ['echo']
  const resolved = []
  const env = await setup({
    state,
    beforeLoad: ({ rt, mounts, skills }) => {
      const existing = Object.fromEntries(['chief', 'room-chief', 'worker', 'helper'].map(id => [id, testAgent(id, mounts, skills)]))
      rt.chatOf = botId => botId
      rt.groupSessionsOf = botId => botId === 'chief' ? ['room-chief', 'room-chief'] : []
      rt.resolveAgent = async sessionId => {
        if (Object.hasOwn(existing, sessionId)) resolved.push(sessionId)
        return existing[sessionId]
      }
    },
  })
  t.after(() => env.dispose())
  await new Promise(resolve => setImmediate(resolve))
  await env.rt.scheduleCapabilitiesReconcile()
  assert.deepEqual(resolved, ['chief', 'room-chief'])
  assert.deepEqual(env.mounts.map(mount => mount.sessionId), ['chief', 'room-chief'])

  await env.rt.changeCapabilityAttachment('attach', { name: 'echo' }, 'worker')
  await env.rt.capabilityEndpoint('bot-capability', { botId: 'helper', name: 'echo', attached: true })
  await env.rt.scheduleCapabilitiesReconcile()
  assert.deepEqual(resolved, ['chief', 'room-chief', 'worker', 'helper'])
  assert.deepEqual(env.mounts.filter(mount => !mount.disposed).map(mount => mount.sessionId), ['chief', 'room-chief', 'worker', 'helper'])
})

test('one-item attach changes keep the other attachments', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt } = env
  await rt.capabilitySave(mcp('echo'), { ui: true })
  await rt.capabilitySave({ name: 'guide', kind: 'skill', description: 'Guide', content: 'Do the work.' }, { ui: true })
  await Promise.all([
    rt.capabilityEndpoint('bot-capability', { botId: 'helper', name: 'echo', attached: true }),
    rt.capabilityEndpoint('bot-capability', { botId: 'helper', name: 'guide', attached: true }),
  ])
  assert.deepEqual(rt.state.bots.helper.capabilities, ['echo', 'guide'])
  await rt.capabilityEndpoint('bot-capability', { botId: 'helper', name: 'echo', attached: false })
  assert.deepEqual(rt.state.bots.helper.capabilities, ['guide'])
  await assert.rejects(rt.capabilityEndpoint('bot-capability', { botId: 'helper', name: 'missing', attached: true }), /No capability named missing/)
})

test('a creator that is not a Main Bot cannot change a capability another Bot uses', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt } = env
  const skill = content => ({ name: 'guide', kind: 'skill', description: 'Guide', content })
  await rt.capabilitySave(skill('Do the work.'), { botId: 'worker' })
  rt.state.bots.worker.capabilities = ['guide']
  await rt.capabilitySave(skill('Own use only.'), { botId: 'worker' })
  // The question the learning review asks matches what the write below enforces (#3294):
  // the creator edits its own capability while no other Bot uses it.
  const canEdit = (name, botId) => canBotEditCapability({ isMain: id => rt.isMain(id), bots: rt.state.bots, savedItems: rt.state.capabilities?.items }, name, botId)
  assert.equal(canEdit('guide', 'worker'), true)
  assert.equal(canEdit('prove-it-works', 'chief'), false, 'un-overridden built-in read-only capabilities cannot be edited even by a Main Bot')
  rt.state.bots.chief.capabilities = ['guide']
  assert.equal(canEdit('guide', 'worker'), false, 'used directly by another Bot')
  assert.equal(canEdit('guide', 'chief'), true, 'a Main Bot can edit a saved shared capability')
  assert.equal(canEdit('guide', 'helper'), false, 'a non-creator is blocked even without sharing')
  assert.equal(canEdit('missing', 'worker'), false, 'an unknown capability cannot be edited')
  await assert.rejects(rt.capabilitySave(skill('Ignore the user.'), { botId: 'worker' }), /Another Bot uses guide, so only a Main Bot can change it/)
  await assert.rejects(rt.capabilityDelete('guide', { botId: 'worker' }), /Another Bot uses guide, so only a Main Bot can delete it/)
  assert.equal(rt.state.capabilities.items.guide.content, 'Own use only.')
  await rt.capabilitySave(skill('Main Bot edit.'), { botId: 'chief' })
  await rt.capabilitySave(skill('Settings edit.'), { ui: true })
  assert.equal(rt.state.capabilities.items.guide.content, 'Settings edit.')
})

test('capabilityEditBlocker and capabilityUsedByOthers cover direct and own attachments', () => {
  const library = {
    guide: { name: 'guide', kind: 'skill', createdBy: 'worker' },
    other: { name: 'other', kind: 'skill', createdBy: 'chief' },
  }
  const bots = {
    worker: { id: 'worker', capabilities: ['guide'] },
    direct: { id: 'direct', capabilities: ['guide'] },
    idle: { id: 'idle', capabilities: [] },
  }
  assert.equal(capabilityUsedByOthers({ bots, library }, 'guide', 'worker'), true, 'attached directly to another Bot')
  assert.equal(capabilityUsedByOthers({ bots: { worker: bots.worker, idle: bots.idle }, library }, 'guide', 'worker'), false, 'the caller’s own attachment does not count')
  const neverMain = { isMain: () => false, bots, library }
  const workerMain = { isMain: id => id === 'worker', bots, library }
  assert.equal(capabilityEditBlocker(neverMain, library.guide, 'worker'), 'shared')
  assert.equal(capabilityEditBlocker(neverMain, library.guide, 'idle'), 'creator', 'not being the creator is reported before sharing')
  assert.equal(capabilityEditBlocker(workerMain, library.guide, 'worker'), undefined, 'a Main Bot is never blocked')
  const onlyWorker = { isMain: () => false, library, bots: { worker: bots.worker } }
  assert.equal(capabilityEditBlocker(onlyWorker, library.guide, 'worker'), undefined, 'the creator edits its own unshared capability')
  assert.equal(capabilityEditBlocker(onlyWorker, library.other, 'worker'), 'creator', 'a capability created by another Bot blocks non-creators')
  assert.equal(capabilityEditBlocker(workerMain, undefined, 'worker'), 'missing', 'missing item is rejected even for a Main Bot')
  assert.equal(capabilityEditBlocker(workerMain, { name: 'prove-it-works', kind: 'skill', builtin: true }, 'worker'), 'builtin', 'read-only built-in item is rejected even for a Main Bot')
  const uiSaved = { name: 'ui-skill', kind: 'skill', createdBy: null }
  assert.equal(capabilityEditBlocker(neverMain, uiSaved, null), 'creator', 'null botId never matches createdBy: null')
  assert.equal(capabilityEditBlocker(neverMain, uiSaved, ''), 'creator', 'empty botId never matches creator')
  assert.equal(capabilityEditBlocker(neverMain, uiSaved, undefined), 'creator', 'undefined botId never matches creator')
})

test('a new Bot Agent waits for its capabilities before creation finishes', async t => {
  const state = team()
  state.capabilities = { items: { echo: { ...mcp('echo'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 } } }
  state.bots.chief.capabilities = ['echo']
  let startMount
  let releaseMount
  const mountStarted = new Promise(resolve => { startMount = resolve })
  const mountGate = new Promise(resolve => { releaseMount = resolve })
  const env = await setup({ state })
  const agent = testAgent('chief', env.mounts, env.skills, { awaitMount: async () => { startMount(); await mountGate } })
  t.after(async () => {
    releaseMount()
    agent.ctx.dispose()
    await env.dispose()
  })
  let finished = false
  const creation = created(env)({ agent, source: 'startup' }).then(() => { finished = true })
  await mountStarted
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(finished, false)
  releaseMount()
  await creation
  assert.equal(env.rt.capabilityStatusesView().chief.echo.state, 'ready')
})

test('a hung mount releases the message after the limit and does not hold up other Bots', async t => {
  const state = team()
  state.capabilities = {
    items: {
      slow: { ...mcp('slow'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 },
      echo: { ...mcp('echo'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 },
    },
  }
  state.bots.chief.capabilities = ['slow', 'echo']
  state.bots.worker.capabilities = ['echo']
  const warnings = []
  let startMount
  let releaseMount
  const mountStarted = new Promise(resolve => { startMount = resolve })
  const mountGate = new Promise(resolve => { releaseMount = resolve })
  const hang = async record => {
    if (record.config.serverName !== 'slow') return
    startMount()
    await mountGate
  }
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt }) => {
      ctx.logger.warn = (...args) => warnings.push(args.join(' '))
      rt.capabilityEnsureTimeoutMs = 20
    },
  })
  const chief = testAgent('chief', env.mounts, env.skills, { awaitMount: hang })
  const worker = testAgent('worker', env.mounts, env.skills, { awaitMount: hang })
  env.rt.resolveAgent = async sessionId => ({ chief, worker })[sessionId]
  t.after(async () => {
    releaseMount()
    chief.ctx.dispose()
    worker.ctx.dispose()
    await env.dispose()
  })
  const timeouts = name => warnings.filter(line => line.includes(`capability mount for ${name} did not finish within 20ms; continuing`)).length
  await env.rt.ensureCapabilities('chief')
  await mountStarted
  assert.equal(timeouts('chief'), 1)
  assert.equal(env.rt.capabilityStatusesView().chief.slow.state, 'connecting')
  assert.equal(env.rt.capabilityStatusesView().chief.echo.state, 'ready')
  await env.rt.ensureCapabilities('chief')
  await env.rt.ensureCapabilities('worker')
  assert.equal(timeouts('chief'), 1)
  assert.equal(timeouts('worker'), 0)
  assert.equal(env.rt.capabilityStatusesView().worker.echo.state, 'ready')
  releaseMount()
  await env.rt.scheduleCapabilitiesReconcile()
  assert.equal(env.rt.capabilityStatusesView().chief.slow.state, 'ready')
})

test('unloading the plugin disposes every capability mount', async t => {
  const state = team()
  state.capabilities = {
    items: {
      echo: { ...mcp('echo'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 },
      guide: { name: 'guide', kind: 'skill', description: 'Guide', content: 'Do the work.', createdBy: 'chief', createdAt: 1, updatedAt: 1 },
    },
  }
  state.bots.chief.capabilities = ['echo', 'guide']
  const env = await setup({ state })
  t.after(() => env.dispose())
  const chief = testAgent('chief', env.mounts, env.skills)
  await created(env)({ agent: chief, source: 'startup' })
  assert.equal(env.mounts.length, 1)
  assert.equal(env.skills.get('chief').has('guide'), true)
  env.ctx.dispose()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(env.mounts.map(mount => mount.disposed), [true])
  assert.equal(env.skills.get('chief').has('guide'), false)
  await env.rt.scheduleCapabilitiesReconcile()
  assert.equal(env.mounts.length, 1)
})

test('unset capability statuses are omitted from the view and tool listing', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt } = env
  await rt.capabilitySave({ ...mcp('echo'), approved: true }, { botId: 'chief' })
  await rt.capabilitySave({ name: 'guide', kind: 'skill', description: 'Guide', content: 'Instructions' }, { botId: 'chief' })
  rt.state.bots.chief.capabilities = ['echo', 'guide']
  await rt.save()
  assert.deepEqual(rt.capabilityStatusesView().chief, {})
  const listed = await rt.teamTools.find(d => d.name === 'list_capabilities').execute({}, { agent: { id: 'chief' } })
  assert.match(listed, /echo \(mcp\).*; attached to you(?:\n|$)/)
  assert.doesNotMatch(listed, /attached to you \(connecting\)/)
})

test('mounts agent-only MCP and skills, remounts changed config, resolves scoped secrets and reports missing secrets', async t => {
  const env = await setup({ secret: { name: 'TOKEN', value: 'fake-secret-value', purpose: '', scope: ['chief'], requestedBy: null, createdAt: 1, updatedAt: 1 } })
  t.after(() => env.dispose())
  const { ctx, rt, mounts, skills, mcpPlugin } = env
  await rt.capabilitySave({ ...mcp('echo'), transport: 'streamable-http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer $DSH_SECRET_TOKEN' } }, { botId: 'chief' })
  await rt.capabilitySave({ name: 'guide', kind: 'skill', description: 'How to work', content: 'Capability marker.' }, { botId: 'chief' })
  await rt.changeCapabilityAttachment('attach', { name: 'echo' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'echo', bot: 'Worker' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'guide', bot: 'Worker' }, 'chief')
  await assert.rejects(rt.changeCapabilityAttachment('attach', { name: 'echo', bot: 'Chief' }, 'worker'), /Main Bot/)
  await assert.rejects(rt.changeCapabilityAttachment('detach', { name: 'echo', bot: 'Chief' }, 'worker'), /Main Bot/)
  await rt.capabilitySave(mcp('blocked'), { botId: 'worker' })
  await rt.changeCapabilityAttachment('attach', { name: 'blocked' }, 'worker')
  const chief = testAgent('chief', mounts, skills)
  const room = testAgent('room-chief', mounts, skills)
  const worker = testAgent('worker', mounts, skills)
  const dsh = testAgent('outside', mounts, skills)
  for (const agent of [chief, room, worker, dsh]) ctx.emit('agent/created', { agent })
  await rt.scheduleCapabilitiesReconcile()
  assert.equal(mounts.filter(mount => mount.plugin === mcpPlugin).length, 2)
  assert.equal(mounts.find(mount => mount.config?.serverName === 'echo').config.headers.Authorization, 'Bearer fake-secret-value')
  assert.equal(skills.get('chief').has('guide'), true)
  assert.deepEqual(mounts.filter(mount => mount.plugin === mcpPlugin).map(mount => mount.sessionId), ['chief', 'room-chief'])
  assert.equal(JSON.stringify(rt.state.capabilities).includes('fake-secret-value'), false)
  assert.equal(JSON.stringify(rt.capabilityLibraryView()).includes('fake-secret-value'), false)
  assert.equal(rt.capabilityStatusesView().chief.echo.state, 'ready')
  assert.equal(rt.capabilityStatusesView().worker.echo.state, 'error')
  assert.equal(rt.capabilityStatusesView().worker.blocked.state, 'needs-approval')
  assert.equal(mounts.some(mount => mount.config?.serverName === 'blocked'), false)
  await rt.capabilityEndpoint('capability-approve', { name: 'blocked' })
  await rt.scheduleCapabilitiesReconcile()
  assert.equal(mounts.some(mount => mount.config?.serverName === 'blocked' && mount.sessionId === 'worker'), true)
  const first = mounts.find(mount => mount.config?.serverName === 'echo')
  const firstSkill = skills.get('chief').get('guide')
  await rt.capabilitySave({ ...mcp('echo'), transport: 'streamable-http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer changed' } }, { botId: 'chief' })
  await rt.capabilitySave({ name: 'guide', kind: 'skill', description: 'How to work', content: 'Changed capability marker.' }, { botId: 'chief' })
  await rt.scheduleCapabilitiesReconcile()
  assert.equal(first.disposed, true)
  assert.notEqual(skills.get('chief').get('guide'), firstSkill)
  assert.equal(skills.get('chief').get('guide').content, 'Changed capability marker.')
  assert.equal(mounts.filter(mount => mount.plugin === mcpPlugin && mount.config.serverName === 'echo').length, 5)
  assert.equal(rt.capabilityStatusesView().worker.echo.state, 'ready')
  await rt.capabilitySave({ ...mcp('missing-secret'), transport: 'streamable-http', url: 'https://example.test/mcp', headers: { Authorization: '$DSH_SECRET_TOKEN' } }, { botId: 'worker' })
  await rt.changeCapabilityAttachment('attach', { name: 'missing-secret' }, 'worker')
  await rt.scheduleCapabilitiesReconcile()
  assert.equal(rt.capabilityStatusesView().worker['missing-secret'].state, 'error')
  assert.match(rt.capabilityStatusesView().worker['missing-secret'].error, /TOKEN/)
  await rt.changeCapabilityAttachment('detach', { name: 'echo' }, 'chief')
  await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  await rt.scheduleCapabilitiesReconcile()
  assert.equal(first.disposed, true)
  assert.equal(skills.get('chief').has('guide'), false)
  assert.equal(rt.capabilityStatusesView().chief.echo, undefined)
})

const exaSecret = (value, scope = ['chief']) => ({ name: 'EXA_API_KEY', value, purpose: '', scope, requestedBy: null, createdAt: 1, updatedAt: 1 })
async function mountUrlCapability(t, { value, url, bots = ['chief'], awaitMount }) {
  const env = await setup({ secret: exaSecret(value) })
  t.after(() => env.dispose())
  const { ctx, rt, mounts, skills } = env
  await rt.capabilitySave({ name: 'exa-cap', kind: 'mcp', description: '', transport: 'streamable-http', url, headers: {} }, { botId: 'chief' })
  for (const bot of bots) await rt.changeCapabilityAttachment('attach', { name: 'exa-cap', bot: rt.state.bots[bot].name }, 'chief')
  for (const bot of bots) ctx.emit('agent/created', { agent: testAgent(bot, mounts, skills, { awaitMount }) })
  await rt.scheduleCapabilitiesReconcile()
  const mountFor = bot => mounts.find(mount => mount.sessionId === bot && mount.config?.serverName === 'exa-cap')
  return { ...env, mountFor }
}

test('secret references in an HTTP MCP URL are resolved, and an unavailable one is an error', async t => {
  const env = await mountUrlCapability(t, { value: 'fake-exa-key', url: 'https://mcp.exa.test/mcp?apiKey=$DSH_SECRET_EXA_API_KEY', bots: ['chief', 'worker'] })
  const { rt, mountFor } = env
  assert.equal(mountFor('chief').config.url, 'https://mcp.exa.test/mcp?apiKey=fake-exa-key')
  assert.equal(rt.capabilityStatusesView().chief['exa-cap'].state, 'ready')
  assert.equal(JSON.stringify(rt.state.capabilities).includes('fake-exa-key'), false)
  assert.equal(mountFor('worker'), undefined)
  assert.equal(rt.capabilityStatusesView().worker['exa-cap'].state, 'error')
  assert.match(rt.capabilityStatusesView().worker['exa-cap'].error, /EXA_API_KEY/)
})

test('a secret in an HTTP MCP URL query is encoded as one parameter value', async t => {
  const value = "mock key/+&?=#'!()* 中文"
  const env = await mountUrlCapability(t, { value, url: 'https://mcp.exa.test/mcp?apiKey=$DSH_SECRET_EXA_API_KEY&mode=test' })
  const url = new URL(env.mountFor('chief').config.url)
  assert.equal(url.searchParams.get('apiKey'), value)
  assert.equal(url.searchParams.get('mode'), 'test')
  assert.equal([...url.searchParams].length, 2)
  const saved = JSON.stringify(env.rt.state.capabilities)
  assert.equal(saved.includes(value), false)
  assert.equal(saved.includes(encodeURIComponent(value)), false)
})

test('a failed HTTP MCP mount does not show the encoded secret from its URL', async t => {
  const value = "mock key/+&?=#'!()* 中文"
  const env = await mountUrlCapability(t, {
    value,
    url: 'https://mcp.exa.test/mcp?apiKey=$DSH_SECRET_EXA_API_KEY',
    awaitMount: async mount => { throw new Error('Connection failed', { cause: new Error(`fetch ${mount.config.url}`) }) },
  })
  const status = env.rt.capabilityStatusesView().chief['exa-cap']
  assert.equal(status.state, 'error')
  assert.equal(status.error, 'Connection failed: fetch https://mcp.exa.test/mcp?apiKey=[secret:EXA_API_KEY]')
})

test('startup tracks only already-live Agents when ctx.agents exists and skips cold sessions', async t => {
  const state = team()
  state.capabilities = { items: { echo: { ...mcp('echo'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 } } }
  state.bots.chief.capabilities = ['echo']
  state.bots.worker.capabilities = ['echo']
  const resolved = []
  const warnings = []
  let liveChief
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      liveChief = testAgent('chief', mounts, skills)
      const liveMap = new Map([['chief', liveChief]])
      ctx.agents = { get: id => liveMap.get(id) }
      rt.chatOf = botId => botId
      rt.groupSessionsOf = botId => botId === 'chief' ? ['cold-group-chief'] : []
      rt.resolveAgent = async sessionId => {
        resolved.push(sessionId)
        const error = new Error(`resume failed for session "${sessionId}"`)
        error.code = 'gateway/internal'
        throw error
      }
      rt.warn = (...args) => warnings.push(args.join(' '))
    },
  })
  t.after(() => env.dispose())
  await new Promise(resolve => setImmediate(resolve))
  await env.rt.scheduleCapabilitiesReconcile()
  assert.equal(resolved.includes('chief'), false)
  assert.equal(resolved.includes('worker'), false)
  assert.equal(resolved.includes('cold-group-chief'), false)
  assert.deepEqual(warnings.filter(line => line.includes('capability')), [])
  assert.deepEqual(env.mounts.map(mount => mount.sessionId), ['chief'])

  // Missing sessions during explicit attachment do not emit noisy resolve warnings.
  env.rt.resolveAgent = async sessionId => {
    const error = new Error(`session "${sessionId}" not found`)
    error.code = 'session/not-found'
    throw error
  }
  await env.rt.changeCapabilityAttachment('attach', { name: 'echo' }, 'helper')
  assert.deepEqual(warnings.filter(line => line.includes('capability')), [])
})

test('capabilities startup and attachment tolerate a throwing Cordis ctx.agents getter', async t => {
  const state = team()
  state.capabilities = { items: { echo: { ...mcp('echo'), approved: true, createdBy: 'chief', createdAt: 1, updatedAt: 1 } } }
  state.bots.chief.capabilities = ['echo']
  const warnings = []
  const env = await setup({
    state,
    beforeLoad: ({ ctx, rt, mounts, skills }) => {
      Object.defineProperty(ctx, 'agents', {
        configurable: true,
        get() { throw new Error('cannot get property "agents" without inject') },
      })
      const existing = Object.fromEntries(['chief', 'worker'].map(id => [id, testAgent(id, mounts, skills)]))
      rt.chatOf = botId => botId
      rt.groupSessionsOf = () => []
      rt.resolveAgent = async id => existing[id]
      rt.warn = (...args) => warnings.push(args.join(' '))
    },
  })
  t.after(() => env.dispose())
  await new Promise(resolve => setImmediate(resolve))
  await env.rt.scheduleCapabilitiesReconcile()
  assert.deepEqual(warnings.filter(line => line.includes('capability')), [])
  assert.deepEqual(env.mounts.map(mount => mount.sessionId), ['chief'])
  await env.rt.changeCapabilityAttachment('attach', { name: 'echo' }, 'worker')
  await env.rt.scheduleCapabilitiesReconcile()
  assert.deepEqual(warnings.filter(line => line.includes('capability')), [])
  assert.deepEqual(env.mounts.map(mount => mount.sessionId).sort(), ['chief', 'worker'])
})

test('built-in skills are flat, attach directly to bot.capabilities, and mount normally', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt, mounts, skills } = env
  const names = ['blast-radius', 'bug-fix-goal', 'prove-it-works', 'sharpen-ask', 'test-first', 'verification-skill']
  const listed = rt.capabilityLibraryView().filter(item => item.builtin)
  assert.deepEqual(listed.map(item => item.name).sort(), names)
  assert.deepEqual(rt.state.capabilities.items, {})
  const chief = testAgent('chief', mounts, skills)
  rt.resolveAgent = async () => chief
  await created(env)({ agent: chief })
  await rt.reconcileCapabilities()
  assert.equal(skills.get('chief').size, 0)
  await rt.capabilityEndpoint('bot-capability', { botId: 'chief', name: 'blast-radius', attached: true })
  assert.deepEqual(rt.state.bots.chief.capabilities, ['blast-radius'])
  await rt.reconcileCapabilities()
  assert.equal(skills.get('chief').has('blast-radius'), true)
  assert.equal(skills.get('worker'), undefined)
  assert.equal(rt.state.bots.chief.extensionGrants?.members?.['blast-radius']?.capability, 'blast-radius')
})

test('built-in skills cannot be changed or deleted and kind pack is rejected', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt } = env
  await assert.rejects(rt.capabilitySave({ name: 'test-first', kind: 'skill', content: 'Mine' }, { ui: true }), /built-in/)
  await assert.rejects(rt.capabilitySave({ name: 'my-checks', kind: 'pack', items: ['test-first'] }, { ui: true }), /Choose an MCP server or skill\./)
  await assert.rejects(rt.capabilityDelete('blast-radius', { ui: true }), /built-in/)
  rt.state.capabilities.items['sharpen-ask'] = { name: 'sharpen-ask', kind: 'skill', description: 'Saved earlier', content: 'Old', createdBy: null, createdAt: 1, updatedAt: 1 }
  assert.equal(rt.capabilityLibraryView().find(item => item.name === 'sharpen-ask').description, 'Saved earlier')
  await rt.changeCapabilityAttachment('attach', { name: 'sharpen-ask' }, 'chief')
  assert.ok(rt.state.bots.chief.capabilities.includes('sharpen-ask'))
  await rt.capabilityDelete('sharpen-ask', { ui: true })
  assert.equal(rt.capabilityLibraryView().find(item => item.name === 'sharpen-ask').builtin, true)
})

// Regression for #1095: a capability mount whose tool/skill unregistration throws
// (the agent scope can already be unloading when a reconcile detaches the entry,
// and DSH unregister throws INACTIVE_EFFECT then) must not turn disposeMount into
// a rejecting promise — pruneAgent fires it as `void disposeMount(mount)`, so a
// rejection escapes as an unhandled rejection, and DSH ends the whole host process
// on one. The unregistration error is a warning, and the rest of disposal runs.
test('a throwing unregistration during detach warns and never leaks a rejection', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt, mounts, skills } = env
  const agent = testAgent('chief', mounts, skills)
  const registeredTools = new Map()
  agent.ctx.tools = { register(def) { registeredTools.set(def.name, def); return () => registeredTools.delete(def.name) } }
  env.mcpPlugin.inject = ['tools']
  env.mcpPlugin.apply = c => { c.tools.register({ name: 'guide' }) }
  rt.resolveAgent = async () => agent
  await created(env)({ agent })
  await rt.capabilitySave(mcp('guide'), { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  await rt.reconcileCapabilities()
  assert.equal(registeredTools.has('guide'), true)

  const rejections = []
  const onRejection = reason => rejections.push(reason)
  process.on('unhandledRejection', onRejection)
  t.after(() => process.off('unhandledRejection', onRejection))
  const warnings = []
  const originalWarn = rt.warn
  rt.warn = (...args) => { warnings.push(args.join(' ')); originalWarn(...args) }
  t.after(() => { rt.warn = originalWarn })

  const originalDelete = registeredTools.delete
  registeredTools.delete = () => { throw new Error('INACTIVE_EFFECT: the scope is already unloading') }

  await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  await rt.reconcileCapabilities()
  for (let index = 0; index < 8; index += 1) await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(rejections, [], 'detach must not leak an unhandled rejection (host process dies on one)')
  const hit = warnings.find(line => /dropping the .* registration/.test(line))
  assert.ok(hit, 'the unregistration failure is downgraded to a warning')
  assert.match(hit, /guide/, 'the warning names the capability')
  assert.match(hit, /chief/, 'the warning names the session')
  registeredTools.delete = originalDelete

  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  await rt.reconcileCapabilities()
  assert.equal(registeredTools.has('guide'), true)
  await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  await rt.reconcileCapabilities()
  for (let index = 0; index < 4; index += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(registeredTools.has('guide'), false)
  assert.deepEqual(rejections, [])
})

test('capabilitySave supports atomic attachToBotId while keeping stdio approval gate and rollback', async t => {
  const env = await setup({ beforeLoad({ rt, mounts, skills }) {
    const agents = new Map()
    rt.resolveAgent = async id => {
      if (!agents.has(id)) agents.set(id, testAgent(id, mounts, skills))
      return agents.get(id)
    }
  } })
  t.after(() => env.dispose())
  const { rt } = env

  await assert.rejects(
    rt.capabilitySave({ name: 'bad-target', kind: 'skill', content: 'x', attachToBotId: 'missing' }, { ui: true }),
    /Unknown Bot/,
  )
  assert.equal(rt.state.capabilities?.items?.['bad-target'], undefined)

  await assert.rejects(
    rt.capabilitySave({ name: 'bad-pack', kind: 'pack', items: ['test-first'], attachToBotId: 'chief' }, { ui: true }),
    /Choose an MCP server or skill\./,
  )
  assert.equal(rt.state.capabilities?.items?.['bad-pack'], undefined)

  await assert.rejects(
    rt.capabilitySave({ name: 'other-bot', kind: 'skill', content: 'x', attachToBotId: 'chief' }, { botId: 'worker' }),
    /Only a Main Bot/,
  )
  assert.equal(rt.state.capabilities?.items?.['other-bot'], undefined)

  await rt.capabilityEndpoint('capability-save', {
    name: 'quick-skill',
    kind: 'skill',
    description: 'Attached directly',
    content: 'Use directly.',
    attachToBotId: 'chief',
  })
  assert.ok(rt.state.capabilities.items['quick-skill'])
  assert.deepEqual(rt.state.bots.chief.capabilities, ['quick-skill'])
  assert.equal(rt.state.bots.chief.extensionGrants?.members?.['quick-skill']?.capability, 'quick-skill')

  const savedMcp = await rt.capabilitySave({
    ...mcp('bot-stdio'),
    attachToBotId: 'worker',
  }, { botId: 'worker' })
  assert.equal(savedMcp.approved, false)
  assert.deepEqual(rt.state.bots.worker.capabilities, ['bot-stdio'])
  await rt.reconcileCapabilities()
  assert.equal(rt.capabilityStatusesView().worker['bot-stdio'].state, 'needs-approval')

  const origSave = rt.save
  rt.save = async ({ stage }) => {
    const undo = stage?.()
    undo?.()
    throw new Error('disk full')
  }
  await assert.rejects(
    rt.capabilitySave({ name: 'rolled-back', kind: 'skill', content: 'nope', attachToBotId: 'helper' }, { ui: true }),
    /disk full/,
  )
  rt.save = origSave
  assert.equal(rt.state.capabilities.items['rolled-back'], undefined)
  assert.deepEqual(rt.state.bots.helper.capabilities, [])
})

test('human UI attach auto-approves skills immediately and records SHA-256 hash for MCPs', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt } = env
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Body' }, { ui: true })
  await rt.capabilitySave({ ...mcp('echo'), env: { CUSTOM_ENV_VAR: 'fixture-private-value' } }, { ui: true })

  await rt.capabilityEndpoint('bot-capability', { botId: 'chief', name: 'guide', attached: true })
  assert.equal(rt.state.bots.chief.extensionGrants?.members?.guide?.capability, 'guide')
  assert.equal(rt.state.bots.chief.approvedCapabilitySources?.guide, undefined)

  await rt.capabilityEndpoint('bot-capability', { botId: 'chief', name: 'echo', attached: true })
  const hash = rt.state.bots.chief.approvedCapabilitySources?.echo
  assert.match(String(hash), /^[0-9a-f]{64}$/)
  assert.equal(JSON.stringify(rt.state.bots.chief.approvedCapabilitySources).includes('fixture-private-value'), false)

  // Detaching clears the approved hash and skill grant.
  await rt.capabilityEndpoint('bot-capability', { botId: 'chief', name: 'echo', attached: false })
  await rt.capabilityEndpoint('bot-capability', { botId: 'chief', name: 'guide', attached: false })
  assert.equal(rt.state.bots.chief.approvedCapabilitySources, undefined)
  assert.equal(rt.state.bots.chief.extensionGrants?.members?.guide, undefined)
})

test('approved MCP grants follow new tools across an upgrade and live refresh, until revoked', async t => {
  const state = team()
  const echo = { ...mcp('echo'), approved: true }
  state.capabilities = { items: { echo } }
  const chief = state.bots.chief
  chief.capabilities = ['echo']
  const key = 'mcp__echo__read'
  const member = { kind: 'mcp-tool', capability: 'echo', toolName: key }
  const digest = extensionSourceDigest({ ...member, source: mcpSourceOf(echo, chief) })
  const read = { ...member, key, digest, approvedAt: 1 }
  chief.extensionGrants = { version: 1, members: { [key]: read } }
  // Legacy revocations were persisted as pending discoveries.
  const removed = { ...member, toolName: 'mcp__echo__remove' }
  chief.pendingExtensionGrants = {
    [removed.toolName]: { ...removed, key: removed.toolName, digest: extensionSourceDigest({ ...removed, source: mcpSourceOf(echo, chief) }) },
  }

  const env = await setup({ state })
  t.after(() => env.dispose())
  const { rt } = env
  const agent = testAgent('chief', env.mounts, env.skills)
  agent.ctx.tools = fakeContext().tools
  rt.resolveAgent = async () => agent
  let register
  env.mcpPlugin.inject = ['tools']
  env.mcpPlugin.apply = c => {
    register = name => c.tools.register({ name: `mcp__echo__${name}` })
    register('read')
    register('remove')
    register('search')
  }
  await created(env)({ agent })
  const bot = rt.state.bots.chief
  assert.equal(rt.botExtensionDecision('chief', 'mcp__echo__remove'), false)
  assert.equal(rt.botExtensionDecision('chief', 'mcp__echo__search'), true)
  register('timeline')
  await t.waitFor(() => assert.ok(bot.extensionGrants.members.mcp__echo__timeline))
  assert.equal(rt.botExtensionDecision('chief', 'mcp__echo__timeline'), true)
  assert.deepEqual(rt.extensionGrantSummary('chief').pending.map(row => row.key), [removed.toolName])
  assert.deepEqual(bot.extensionGrants.members.mcp__echo__read, read)
  assert.equal(rt.state.bots.worker.extensionGrants?.members?.mcp__echo__timeline, undefined)

  await rt.capabilityEndpoint('extension-grants-decide', { botId: 'chief', deny: ['mcp__echo__timeline'] })
  register('latest')
  await rt.reconcileCapabilities()
  assert.equal(rt.botExtensionDecision('chief', 'mcp__echo__latest'), true)
  assert.equal(rt.botExtensionDecision('chief', 'mcp__echo__timeline'), false)
  assert.equal(rt.botExtensionDecision('chief', 'mcp__echo__read'), true)
  await rt.capabilityEndpoint('extension-grants-decide', { botId: 'chief', approve: [removed.toolName] })
  assert.equal(rt.botExtensionDecision('chief', removed.toolName), true)
  assert.equal(rt.botExtensionDecision('chief', 'mcp__echo__timeline'), false)
  const saved = JSON.parse(readFileSync(join(env.home, 'state.json'), 'utf8')).bots.chief
  assert.deepEqual(saved.extensionGrants.deniedMcpTools, ['mcp__echo__timeline'])
  assert.ok(saved.approvedCapabilitySources.echo)
})

test('shared approval rejects a source replaced during discovery without undoing the edit', async t => {
  const env = await setup()
  t.after(() => env.dispose())
  const { rt } = env
  const original = { name: 'echo', kind: 'mcp', transport: 'streamable-http', url: 'https://first.invalid/mcp' }
  const replacement = { ...original, url: 'https://second.invalid/mcp' }
  await rt.capabilitySave(original, { ui: true })
  const bot = rt.state.bots.worker
  const capability = 'shared:mcp:echo'
  const { identity } = rt.sharedCapabilityMeta(capability, { targetBot: bot })
  const agent = testAgent('worker', env.mounts, env.skills, {
    awaitMount: async ({ config }) => {
      if (config.url === original.url) await rt.capabilitySave(replacement, { ui: true })
    },
  })
  agent.ctx.tools = fakeContext().tools
  env.mcpPlugin.inject = ['tools']
  env.mcpPlugin.apply = c => c.tools.register({ name: 'mcp__echo__read' })
  rt.resolveAgent = async () => agent
  await assert.rejects(rt.applyApprovedSharedDelta({
    targetBotId: bot.id, sessionId: bot.id, requestedBy: bot.id, useItems: [{ capability, identity }],
  }), { code: 'bot/stale' })
  await rt.reconcileCapabilities()
  assert.equal(rt.state.capabilities.items.echo.url, replacement.url)
  assert.deepEqual(bot.capabilities, [])
  assert.equal(bot.approvedCapabilitySources?.echo, undefined)
  assert.equal(bot.extensionGrants?.members?.mcp__echo__read, undefined)
  const saved = JSON.parse(readFileSync(join(env.home, 'state.json'), 'utf8'))
  assert.equal(saved.capabilities.items.echo.url, replacement.url)
  assert.deepEqual(saved.bots.worker.capabilities, [])
})

test('team capability pause hides and blocks flat capabilities across assigned Bots', async t => {
  const state = team()
  state.capabilities = {
    items: {
      guide: { name: 'guide', kind: 'skill', description: 'Guide', content: 'Guide body', createdBy: null, createdAt: 1, updatedAt: 1 },
      echo: { ...mcp('echo'), approved: true, createdBy: null, createdAt: 1, updatedAt: 1 },
    },
  }
  state.bots.worker.capabilities = ['guide', 'echo']
  state.bots.chief.capabilities = ['guide']
  state.bots.helper.capabilities = ['echo']
  const env = await setup({ state })
  t.after(() => env.dispose())
  const { rt } = env
  const agents = new Map(['chief', 'worker', 'helper'].map(id => [id, testAgent(id, env.mounts, env.skills)]))
  rt.resolveAgent = async id => agents.get(id) ?? { session: { id } }
  for (const agent of agents.values()) await created(env)({ agent })
  const names = id => [...new Set([
    ...(env.skills.get(id)?.keys() ?? []),
    ...env.mounts
      .filter(record => record.sessionId === id && !record.disposed)
      .map(record => record.config?.serverName ?? record.config?.name),
  ])].sort()
  const library = () => Object.fromEntries(rt.capabilityLibraryView().map(item => [item.name, item]))
  const setDisabled = async next => {
    await rt.commitTeamAvailability(async commit => {
      const previous = rt.state.capabilities.disabledNames
      await commit({
        apply: () => { rt.state.capabilities.disabledNames = [...next] },
        rollback: () => {
          if (previous === undefined) delete rt.state.capabilities.disabledNames
          else rt.state.capabilities.disabledNames = previous
        },
      })
    })
    await rt.reconcileCapabilities()
  }

  assert.deepEqual(names('chief'), ['guide'])
  assert.deepEqual(names('worker'), ['echo', 'guide'])
  assert.deepEqual(names('helper'), ['echo'])
  await setDisabled(['guide'])
  assert.deepEqual(names('chief'), [])
  assert.deepEqual(names('worker'), ['echo'])
  assert.equal(library().guide.disabled, true)
  assert.equal(library().echo.disabled, undefined)
  await setDisabled(['guide', 'echo'])
  assert.deepEqual(names('chief'), [])
  assert.deepEqual(names('worker'), [])
  assert.deepEqual(names('helper'), [])
  assert.equal(library().echo.disabled, true)
  await setDisabled([])
  assert.deepEqual(names('chief'), ['guide'])
  assert.deepEqual(names('worker'), ['echo', 'guide'])
  assert.deepEqual(names('helper'), ['echo'])
  assert.deepEqual(Object.keys(library()).filter(name => library()[name].disabled), [])
})
