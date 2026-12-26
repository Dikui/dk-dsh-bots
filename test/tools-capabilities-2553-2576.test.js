// Regression tests for two host bugs:
//   #2553 — `new-part: ctx.tools.schemas is not a function` on DSH 0.2.3-alpha.3,
//     where the tools service renamed schemas()/definitions() to getAll(). Tool
//     scoping must enumerate through whichever API the host offers, never throw
//     a TypeError, and must not silently expose denied connector/plugin/hidden
//     tools when enumeration is unavailable.
//   #2576 — detach_capability reported success but never took effect and
//     state.json never updated: capability mutations rode non-required saves,
//     whose writes the store can skip silently, so the in-memory change never
//     reached the disk and `capabilitiesStateSaved` never fired the reconcile
//     that unmounts the capability. Mutations must ride required saves, roll
//     back in memory when the write fails, and detach must report honestly
//     (no-op detach, pack-inherited capability).
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { toolSchemasByName, toolSchemasOf } from '../src/host/tools.js'
import { answerProposal, reopenProposal } from '../src/host/grant-approvals.js'
import { fakeContext } from './fake-ctx.js'

function patchFsp(method, replace) {
  const original = fsp[method]
  fsp[method] = replace(original)
  syncBuiltinESMExports()
  return () => {
    fsp[method] = original
    syncBuiltinESMExports()
  }
}

const team = () => ({
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', sessionId: 'chief', name: 'Chief', capabilities: [], createdAt: 1 },
    worker: { id: 'worker', sessionId: 'worker', name: 'Worker', capabilities: [], createdAt: 2 },
  },
  rooms: { room: { id: 'room', members: ['chief'], sessions: { chief: 'room-chief' }, admin: 'chief', mode: 'everyone' } },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  revision: 1,
})

function home() {
  const directory = mkdtempSync(join(tmpdir(), 'dsb-2553-2576-'))
  writeFileSync(join(directory, 'state.json'), JSON.stringify(team()))
  return directory
}

// One scoped Agent whose ctx records every tools.restrict()/register() call.
function scopedAgent(sessionId, record) {
  const agent = {
    id: sessionId,
    session: { id: sessionId, header: { cwd: '/team' } },
    status: 'idle',
    ctx: {
      tools: {
        register: (tool) => { record.registrations.push({ sessionId, name: tool.name }); return () => {} },
        restrict: (filter) => {
          const entry = { sessionId, deny: [...(filter.deny ?? [])], lifted: false }
          record.restrictions.push(entry)
          return () => { entry.lifted = true }
        },
      },
      effect: execute => (typeof execute === 'function' ? execute() : undefined),
      on: () => () => {},
      isolate: fakeContext().isolate,
    },
  }
  return agent
}

function setup({ tools, services = {} } = {}) {
  const directory = home()
  const ctx = fakeContext({ services })
  if (tools !== undefined) {
    for (const key of Object.keys(ctx.tools)) delete ctx.tools[key]
    Object.assign(ctx.tools, tools)
  }
  const rt = createRuntime(ctx, { home: directory, github: false, diagnosticsFile: false })
  ctx.sessionTitle = { rename: async () => {} }
  const record = { registrations: [], restrictions: [] }
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) agents.set(sessionId, scopedAgent(sessionId, record))
    return agents.get(sessionId)
  }
  rt.resolveAgent = async sessionId => agentOf(sessionId)
  return {
    ctx,
    rt,
    record,
    agentOf,
    home: directory,
    async stop() {
      ctx.dispose()
      rmSync(directory, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

const stateFile = directory => JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8'))

// ---------------------------------------------------------------------------
// #2553 — ctx.tools.getAll() support & missing-registry resilience (DSH 0.2.3+)
// ---------------------------------------------------------------------------

test('#2553 toolSchemasOf reads getAll() on DSH 0.2.3+ hosts and projects schema fields only', () => {
  const ctx = {
    tools: {
      getAll: () => [{
        name: 'seen',
        description: 'd',
        parameters: { type: 'object' },
        output: { schema: {}, render: () => [] },
        execute: async () => {},
        guidance: { order: 1 },
      }],
    },
  }
  const agent = { id: 'a' }
  const schemas = toolSchemasOf(ctx, agent)
  assert.equal(Array.isArray(schemas), true)
  assert.deepEqual(schemas, [{ name: 'seen', description: 'd', parameters: { type: 'object' } }])
})

test('#2553 toolSchemasOf returns undefined when the host offers no enumeration and when it throws', () => {
  assert.equal(toolSchemasOf({ tools: {} }, { id: 'a' }), undefined)
  assert.equal(toolSchemasOf({}, { id: 'a' }), undefined)
  assert.equal(toolSchemasOf({ tools: { getAll: () => { throw new Error('root unavailable') } } }, { id: 'a' }), undefined)
})

test('#2553 scoping a Bot Agent never throws when schemas is absent (DSH 0.2.3)', async t => {
  for (const variant of ['getAll', 'none']) {
    await t.test(variant, async t => {
      const tools = {
        register: () => () => {},
        restrict: () => () => {},
        guard: () => () => {},
        ...(variant === 'getAll'
          ? { getAll: () => [{ name: 'ask_user_question', description: '', parameters: {} }, { name: 'subagent', description: '', parameters: {} }] }
          : {}),
      }
      const env = setup({ tools })
      t.after(env.stop)
      await env.rt.load()
      const agent = env.agentOf('chief')
      // The exact crash path of #2553: hideBotUnusedTools ran unguarded ctx.tools.schemas().
      assert.doesNotThrow(() => env.rt.hideBotUnusedTools(agent))
      // Hidden global tools are masked — through getAll() enumeration, or
      // fail-closed blind deny when the host offers no enumeration at all.
      const denied = env.record.restrictions.flatMap(entry => entry.deny)
      assert.ok(denied.includes('ask_user_question'), `${variant}: ask_user_question is masked, got ${JSON.stringify(denied)}`)
      assert.ok(denied.includes('subagent'), `${variant}: subagent is masked, got ${JSON.stringify(denied)}`)
    })
  }
})

test('#2553 agent/created never crashes new-part flows when enumeration is missing or throwing', async t => {
  const tools = {
    register: () => () => {},
    restrict: () => () => {},
    guard: () => () => {},
    getAll: () => { throw new Error('ToolRegistryUnavailableError: no root') },
  }
  const env = setup({ tools })
  t.after(env.stop)
  await env.rt.load()
  const listener = env.ctx.listeners.get('agent/created').find(fn => String(fn).includes('hideBotUnusedTools'))
  assert.ok(listener)
  const agent = env.agentOf('chief')
  await assert.doesNotReject(listener({ agent }))
  // Even with enumeration throwing, hidden tools are blind-denied (fail closed).
  const denied = env.record.restrictions.flatMap(entry => entry.deny)
  assert.ok(denied.includes('ask_user_question'), `hidden tools masked despite enumeration failure, got ${JSON.stringify(denied)}`)
})

test('#2553 syncScopedTools sweeps live Agents without throwing when schemas is absent', async t => {
  const tools = { register: () => () => {}, restrict: () => () => {}, guard: () => () => {} }
  const env = setup({ tools })
  t.after(env.stop)
  await env.rt.load()
  const agent = env.agentOf('chief')
  env.ctx.get = name => (name === 'agents' ? { list: () => [agent], get: () => agent } : undefined)
  assert.doesNotThrow(() => env.rt.syncScopedTools?.())
})

test('#2553 system-prompt assembly never throws when schemas is absent', async t => {
  const tools = {
    register: () => () => {},
    restrict: () => () => {},
    guard: () => () => {},
    getAll: () => [{ name: 'ask_user_question', description: '', parameters: {} }],
  }
  const env = setup({ tools })
  t.after(env.stop)
  await env.rt.load()
  const agent = env.agentOf('chief')
  env.rt.hideBotUnusedTools(agent)
  const listener = env.ctx.listeners.get('system-prompt/assemble').find(fn => fn.name === 'scopeTeamTools')
  assert.ok(listener)
  const assembled = await listener({}, { agent }, async () => ({
    tools: [{ name: 'unrelated' }, { name: 'ask_user_question' }, { name: 'im_send' }],
  }))
  // Missing schemas must not implicitly grant an unapproved tool to either profile.
  assert.deepEqual(assembled, { tools: [] })
  env.rt.state.bots.chief.private = true
  const privateAssembled = await listener({}, { agent }, async () => ({ tools: [{ name: 'unrelated' }, { name: 'im_send' }] }))
  assert.deepEqual(privateAssembled, { tools: [] })
})

// ---------------------------------------------------------------------------
// #2576 — detach reports success without effect; state.json never updates
// ---------------------------------------------------------------------------

test('#2576 attach then detach persists to state.json and reload shows the capability gone', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide', bot: 'Worker' }, 'chief')
  assert.deepEqual(rt.state.bots.worker.capabilities, ['guide'])
  assert.deepEqual(stateFile(env.home).bots.worker.capabilities, ['guide'], 'attach lands in state.json')
  await rt.changeCapabilityAttachment('detach', { name: 'guide', bot: 'Worker' }, 'chief')
  assert.deepEqual(rt.state.bots.worker.capabilities, [])
  assert.deepEqual(stateFile(env.home).bots.worker.capabilities, [], 'detach lands in state.json')

  // Simulated restart: a fresh runtime over the same directory sees the capability gone.
  const ctx2 = fakeContext({ services: {} })
  const rt2 = createRuntime(ctx2, { home: env.home, github: false, diagnosticsFile: false })
  ctx2.sessionTitle = { rename: async () => {} }
  await rt2.load()
  assert.deepEqual(rt2.state.bots.worker.capabilities, [], 'a restart keeps the detach')
  ctx2.dispose()
})

test('#2576 detach unmounts the skill from the live Agent without a manual reconcile', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt, ctx } = env
  await rt.load()
  const mounts = []
  const skillsBySession = new Map()
  const skills = new Map()
  skillsBySession.set('chief', skills)
  const disposers = []
  const agentCtx = {
    isolate: fakeContext().isolate,
    effect(execute) { const dispose = execute(); if (typeof dispose === 'function') disposers.push(dispose) },
    plugin(plugin, config) {
      const record = { plugin, config, disposed: false }
      mounts.push(record)
      if (plugin.inject?.includes('skills')) {
        plugin.apply({
          skills: { register(skill) { skills.set(skill.name, skill); return () => skills.delete(skill.name) } },
          effect: execute => { record.cleanup = execute() },
        })
      }
      return { await: async () => {}, dispose: () => { record.disposed = true; record.cleanup?.() } }
    },
    dispose() { for (const dispose of disposers.reverse()) dispose() },
  }
  const agent = { id: 'chief', session: { id: 'chief' }, ctx: agentCtx, status: 'running' }
  rt.resolveAgent = async () => agent
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const created = ctx.listeners.get('agent/created').find(listener => listener.name === 'prepareCapabilities')
  await created({ agent })
  const hasGuide = () => rt.botCapabilitySkills('chief').some(skill => skill.name === 'guide')
  assert.equal(skills.has('guide'), false, 'no native registration')
  assert.equal(hasGuide(), true, 'skill mounts privately on the live Agent')
  await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  // The save completing fires capabilitiesStateSaved, whose reconcile prunes the mount.
  for (let attempt = 0; attempt < 50 && hasGuide(); attempt += 1) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(hasGuide(), false, 'the skill unmounts after detach')
})

test('#2576 a failed save rejects the detach and rolls the attachment back in memory', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'])

  // A write that cannot land (the store skipped or failed it) must surface as an
  // error — never as the silent success of #2576 — and leave the memory state intact.
  const realSave = rt.save
  rt.save = options => (options?.required === true ? Promise.reject(new Error('write skipped: host is read-only')) : realSave(options))
  await assert.rejects(rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief'), /write skipped|cannot save/)
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'], 'memory keeps the attachment when the write fails')
  rt.save = realSave

  // Once writes go through again the detach succeeds — both in memory and on disk.
  await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  assert.deepEqual(rt.state.bots.chief.capabilities, [])
  assert.deepEqual(stateFile(env.home).bots.chief.capabilities, [])
})

test('#2576 detach of a never-attached capability does not claim success', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  const result = await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  assert.equal(result.changed, false, 'nothing was attached, so nothing changed')
  assert.equal(result.attached, false)
})

test('#2576 detach of a pack-inherited skill reports the inheritance instead of success', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.capabilitySave({ name: 'bundle', kind: 'pack', items: ['guide'] }, { ui: true })
  // The pack is attached always-on: guide is mounted only through the pack.
  await rt.changeCapabilityAttachment('attach', { name: 'bundle' }, 'chief')
  const result = await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  assert.equal(result.changed, false, 'guide was never directly attached')
  assert.deepEqual(result.inheritedVia, ['bundle'], 'the inheritance is reported')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['bundle'], 'the pack stays attached')

  // Even when the direct attachment really existed, detaching it must disclose the rest.
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const direct = await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  assert.equal(direct.changed, true)
  assert.deepEqual(direct.inheritedVia, ['bundle'], 'still mounted through the pack after the direct detach')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['bundle'])
})

test('a Bot can discover a skill but only a local user can approve adding it to its catalog', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  const exec = { agent: env.agentOf('worker') }
  const call = (name, args) => rt.teamTools.find(tool => tool.name === name).execute(args, exec)
  const hidden = rt.hiddenSessionTools('worker')
  assert.equal(hidden.has('use_pack'), true)
  assert.equal(hidden.has('list_capabilities'), false)
  assert.match(await call('list_capabilities', {}), /guide \(skill\)/)
  assert.equal(rt.approvalsView().length, 0)
  // Reject first (and verify non-local channels are refused).
  const firstMsg = await call('attach_capability', { name: 'guide', mode: 'catalog' })
  assert.match(firstMsg, /awaiting user approval/i)
  const card = (rt.state.configProposals?.worker ?? []).find(p => p.status === 'pending')
  assert.ok(card)
  assert.deepEqual(rt.botOf('worker').packs ?? [], [])
  await assert.rejects(
    () => answerProposal(rt, { body: { id: card.id, approve: true, version: card.version, channel: 'im' }, answerLegacy: async () => {} }),
    { code: 'bot/refused' },
  )
  const rejected = await answerProposal(rt, { body: { id: card.id, approve: false, version: card.version }, answerLegacy: async () => {} })
  assert.equal(rejected.proposal.status, 'rejected')
  assert.deepEqual(rt.botOf('worker').packs ?? [], [])
  // Reopen and approve locally -> added to catalog.
  const reopened = await reopenProposal(rt, { id: card.id, version: rejected.proposal.version })
  const approved = await answerProposal(rt, { body: { id: card.id, approve: true, version: reopened.proposal.version }, answerLegacy: async () => {} })
  assert.equal(approved.applied, true)
  assert.deepEqual(rt.botOf('worker').packs ?? [], ['guide'])
})

test('#2576 the detach tool output is honest about no-ops and pack inheritance', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  rt.requestActionApproval = async () => 'allowed-once'
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.capabilitySave({ name: 'bundle', kind: 'pack', items: ['guide'] }, { ui: true })
  const tool = rt.teamTools.find(def => def.name === 'detach_capability')
  const exec = { agent: { id: 'chief' } }

  // Never attached: no "Detached" claim.
  const noop = await tool.execute({ name: 'guide' }, exec)
  assert.doesNotMatch(String(noop), /^Detached/, `no-op detach must not claim success, got: ${noop}`)

  // Directly attached: honest detach.
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const detached = await tool.execute({ name: 'guide' }, exec)
  assert.match(String(detached), /Detached guide/)

  // Inherited through an always-on pack: the inheritance is disclosed.
  await rt.changeCapabilityAttachment('attach', { name: 'bundle' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const inherited = await tool.execute({ name: 'guide' }, exec)
  assert.match(String(inherited), /bundle/, `pack inheritance disclosed, got: ${inherited}`)
  assert.match(String(inherited), /still/)
})

test('#2576 read-only hosts refuse the detach instead of reporting success', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')

  // Hand the lock to a live foreign holder: this host turns read-only.
  writeFileSync(join(env.home, 'state.lock'), JSON.stringify({ pid: 1, host: 'foreign-host', token: 'foreign', since: Date.now() }))
  await rt.refresh()
  assert.notEqual(rt.readOnly(), undefined, 'a live foreign lock holder makes this host read-only')
  await assert.rejects(rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief'), /open in another dsh|read-only|cannot/)
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'], 'a refused detach changes nothing')
})

test('#2576 a mid-flight lock takeover rejects the save and rolls the detach back', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'])

  // writeCheck() passes — the lock file still shows this host's token — then a
  // foreign host takes the lock over before the required write runs: the write
  // fails with ELOCKLOST, so the detach must reject and restore memory (#2576).
  writeFileSync(join(env.home, 'state.lock'), JSON.stringify({ pid: 1, host: 'foreign-host', token: 'foreign', since: Date.now() }))
  await assert.rejects(rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief'), /lock|cannot save|read-only/i)
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'], 'the detach is rolled back when the write cannot land')
})

test('#2576 capability approval and deletion also ride required saves', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'echo', kind: 'mcp', transport: 'stdio', command: 'node', args: [], env: {} }, { ui: true })
  const requiredSaves = []
  const realSave = rt.save
  rt.save = (options) => { if (options?.required === true) requiredSaves.push('required'); return realSave(options) }
  await rt.capabilityEndpoint('capability-approve', { name: 'echo' })
  await rt.capabilityEndpoint('capability-delete', { name: 'echo' })
  assert.ok(requiredSaves.length >= 2, `mutations use required saves (got ${requiredSaves.length})`)
})

// ---------------------------------------------------------------------------
// Review round 1 — PTC run_code masking, exact-name fail-closed, serialization
// ---------------------------------------------------------------------------

test('#2553 toolSchemasOf treats a PTC run_code-only list as non-enumerable', () => {
  const ptc = { tools: { getAll: () => [{ name: 'run_code', description: 'Run code', parameters: {} }] } }
  assert.equal(toolSchemasOf(ptc, { id: 'a' }), undefined, 'a sole run_code transport entry is not an enumeration')
  const mixed = { tools: { getAll: () => [{ name: 'run_code', parameters: {} }, { name: 'bash', parameters: {} }] } }
  assert.deepEqual(toolSchemasOf(mixed, { id: 'a' })?.map(schema => schema.name), ['run_code', 'bash'], 'run_code among other tools stays enumerable')
})

test('#2553 toolSchemasOf filters invalid entries and detaches parameters', () => {
  const parameters = { type: 'object', properties: { q: { type: 'string' } } }
  const ctx = {
    tools: {
      getAll: () => [
        null,
        'a-string',
        { description: 'no name' },
        { name: 'valid', description: 'd', parameters },
      ],
    },
  }
  const schemas = toolSchemasOf(ctx, { id: 'a' })
  assert.deepEqual(schemas?.map(schema => schema.name), ['valid'], 'entries without a string name are filtered')
  assert.notEqual(schemas[0].parameters, parameters, 'parameters are detached from the live definition')
  assert.deepEqual(schemas[0].parameters, parameters)
  parameters.properties.q.type = 'number'
  assert.equal(schemas[0].parameters.properties.q.type, 'string', 'later host mutations do not leak into the projection')
})

test('#2553 a PTC run_code-only transport list does not disarm the hidden or exact masks', async t => {
  const tools = {
    register: () => () => {},
    restrict: () => () => {},
    guard: () => () => {},
    getAll: () => [{ name: 'run_code', description: 'PTC transport', parameters: {} }],
  }
  const env = setup({ tools })
  t.after(env.stop)
  await env.rt.load()
  const agent = env.agentOf('chief')
  env.rt.hideBotUnusedTools(agent)
  const denied = env.record.restrictions.flatMap(entry => entry.deny)
  assert.ok(denied.includes('ask_user_question'), `hidden tools are blind-denied under PTC, got ${JSON.stringify(denied)}`)
  assert.ok(denied.includes('subagent'), `delegation tools are blind-denied under PTC, got ${JSON.stringify(denied)}`)
})


test('#2553 maskHiddenTools does not latch restricted when every blind restrict() throws', async t => {
  const tools = {
    register: () => () => {},
    restrict: () => () => {},
    guard: () => () => {},
    // No enumeration at all: the hidden mask runs blind.
  }
  const env = setup({ tools })
  t.after(env.stop)
  await env.rt.load()
  const agent = env.agentOf('chief')
  // The Agent's own restrict throws — a host mid-scope swap: the first mask
  // applies nothing, so it must not latch restricted and never retry.
  let restrictCalls = 0
  const originalRestrict = agent.ctx.tools.restrict
  agent.ctx.tools.restrict = () => { restrictCalls += 1; throw new Error('scope swap in progress') }
  assert.throws(() => env.rt.hideBotUnusedTools(agent), /scope swap in progress/)
  assert.ok(restrictCalls > 0, 'restrict was attempted')
  const before = restrictCalls
  assert.throws(() => env.rt.hideBotUnusedTools(agent), /scope swap in progress/)
  assert.ok(restrictCalls > before, 'a failed blind mask does not latch restricted, so scoping retries')
  // Once the host accepts restrictions again, the retried mask applies.
  agent.ctx.tools.restrict = originalRestrict
  env.rt.hideBotUnusedTools(agent)
  const denied = env.record.restrictions.flatMap(entry => entry.deny)
  assert.ok(denied.includes('ask_user_question'), 'the retried mask lands once restrict works again')
})



// ---------------------------------------------------------------------------
// Review round 1 — serialized capability mutations and honest rollback
// ---------------------------------------------------------------------------

test('#2576 concurrent attach/detach mutations serialize and roll back independently', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.capabilitySave({ name: 'extra', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')

  // Every required save fails: both concurrent mutations must reject, each
  // rolling back only its own change — the detach never sticks, the attach
  // never half-applies.
  const realSave = rt.save
  rt.save = options => (options?.required === true ? Promise.reject(new Error('write skipped: host is read-only')) : realSave(options))
  const [detached, attached] = await Promise.allSettled([
    rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief'),
    rt.changeCapabilityAttachment('attach', { name: 'extra' }, 'chief'),
  ])
  assert.equal(detached.status, 'rejected', 'the failing detach rejects')
  assert.equal(attached.status, 'rejected', 'the failing attach rejects')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'], 'both rollbacks restore the committed state')
  assert.deepEqual(rt.state.bots.chief.packs ?? [], [], 'no pack half-applies')

  // The queue survives rejections: once writes land again, mutations succeed.
  rt.save = realSave
  await rt.changeCapabilityAttachment('attach', { name: 'extra' }, 'chief')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide', 'extra'])
})

test('#2576 a failed catalog detach never drops bot.packs in memory so scoped pack tools stay served', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.capabilitySave({ name: 'bundle', kind: 'pack', items: ['guide'] }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'bundle', mode: 'catalog' }, 'chief')
  assert.deepEqual(rt.state.bots.chief.packs, ['bundle'])

  const statePath = join(env.home, 'state.json')
  let packsDuringWrite
  const restore = patchFsp('writeFile', original => async (path, ...args) => {
    if (String(path).startsWith(`${statePath}.`)) {
      packsDuringWrite = [...(rt.state.bots.chief.packs ?? [])]
      throw Object.assign(new Error('disk write failed'), { code: 'EIO' })
    }
    return original(path, ...args)
  })
  t.after(restore)

  await assert.rejects(rt.changeCapabilityAttachment('detach', { name: 'bundle' }, 'chief'), /disk write failed/)
  assert.deepEqual(packsDuringWrite, ['bundle'], 'bot.packs stays committed during async I/O so use_pack/drop_pack are never transiently dropped')
  assert.deepEqual(rt.state.bots.chief.packs, ['bundle'], 'the catalog pack remains intact after failure')
  assert.deepEqual(stateFile(env.home).bots.chief.packs, ['bundle'], 'disk keeps the catalog pack')
})

test('#2576 a catalog-only pack reads as available, not mounted, after a detach', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  rt.requestActionApproval = async () => 'allowed-once'
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.capabilitySave({ name: 'bundle', kind: 'pack', items: ['guide'] }, { ui: true })
  const tool = rt.teamTools.find(def => def.name === 'detach_capability')
  const exec = { agent: { id: 'chief' } }

  // Catalog attachment plus direct attachment: detaching the direct one must
  // not claim the skill is still mounted — use_pack would only load it on demand.
  await rt.changeCapabilityAttachment('attach', { name: 'bundle', mode: 'catalog' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const detached = await tool.execute({ name: 'guide' }, exec)
  assert.match(String(detached), /Detached guide/)
  assert.doesNotMatch(String(detached), /still mounted/, `a catalog-only pack is not mounted, got: ${detached}`)
  assert.match(String(detached), /available/, `the catalog availability is disclosed, got: ${detached}`)

  // A no-op detach with catalog-only inheritance does not call it mounted either.
  const noop = await tool.execute({ name: 'guide' }, exec)
  assert.doesNotMatch(String(noop), /mounted/, `no-op detach stays honest about catalog-only packs, got: ${noop}`)
  assert.match(String(noop), /available/, `the catalog is disclosed, got: ${noop}`)

  // An always-on pack, by contrast, really keeps it mounted.
  await rt.changeCapabilityAttachment('attach', { name: 'bundle' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const mounted = await tool.execute({ name: 'guide' }, exec)
  assert.match(String(mounted), /still mounted/, `an always-on pack keeps it mounted, got: ${mounted}`)
})

// ---------------------------------------------------------------------------
// Review round 2 — P1-1..P1-5 + non-blocking detached parameters fallback
// ---------------------------------------------------------------------------

test('#2576 P1-1 concurrent delete + attach serializes existence checks and leaves no dangling attachment', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })

  const statePath = join(env.home, 'state.json')
  const atDeleteWrite = Promise.withResolvers()
  const releaseDeleteWrite = Promise.withResolvers()
  let gated = false
  const restore = patchFsp('writeFile', original => async (path, ...args) => {
    if (!gated && String(path).startsWith(`${statePath}.`)) {
      gated = true
      atDeleteWrite.resolve()
      await releaseDeleteWrite.promise
    }
    return original(path, ...args)
  })
  t.after(() => {
    releaseDeleteWrite.resolve()
    restore()
  })

  // Start delete first; while delete is in flight on disk, race BOTH attach
  // entrypoints (`changeCapabilityAttachment` and `bot-capability` UI endpoint).
  const deleting = rt.capabilityDelete('guide', { ui: true })
  await atDeleteWrite.promise
  const racingBotAttach = rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const racingUiAttach = rt.capabilityEndpoint('bot-capability', { botId: 'worker', name: 'guide', attached: true })
  releaseDeleteWrite.resolve()

  const [delResult, botAttachResult, uiAttachResult] = await Promise.allSettled([deleting, racingBotAttach, racingUiAttach])
  assert.equal(delResult.status, 'fulfilled', 'delete succeeds')
  assert.equal(botAttachResult.status, 'rejected', 'concurrent tool attach rejects after delete')
  assert.match(String(botAttachResult.reason?.message), /No capability named guide/)
  assert.equal(uiAttachResult.status, 'rejected', 'concurrent UI attach rejects after delete')
  assert.match(String(uiAttachResult.reason?.message), /No capability named guide/)
  assert.deepEqual(rt.state.bots.chief.capabilities ?? [], [], 'chief has no dangling attachment in memory')
  assert.deepEqual(rt.state.bots.worker.capabilities ?? [], [], 'worker has no dangling attachment in memory')
  assert.deepEqual(stateFile(env.home).bots.chief.capabilities ?? [], [], 'chief has no dangling attachment on disk')
  assert.deepEqual(stateFile(env.home).bots.worker.capabilities ?? [], [], 'worker has no dangling attachment on disk')
  assert.equal(stateFile(env.home).capabilities.items.guide, undefined, 'deleted capability is absent on disk')
})

test('#2576 P1-2 failed detach never exposes uncommitted state to concurrent rt.save() callers', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  assert.deepEqual(stateFile(env.home).bots.chief.capabilities, ['guide'])

  const statePath = join(env.home, 'state.json')
  const atDetachWrite = Promise.withResolvers()
  const failDetachWrite = Promise.withResolvers()
  let writeAttempt = 0
  let capsDuringDetachWrite
  const restore = patchFsp('writeFile', original => async (path, ...args) => {
    if (String(path).startsWith(`${statePath}.`)) {
      writeAttempt += 1
      if (writeAttempt === 1) {
        capsDuringDetachWrite = [...(rt.state.bots.chief.capabilities ?? [])]
        atDetachWrite.resolve()
        await failDetachWrite.promise
        throw Object.assign(new Error('synthetic EIO on detach'), { code: 'EIO' })
      }
    }
    return original(path, ...args)
  })
  t.after(() => {
    failDetachWrite.resolve()
    restore()
  })

  const detaching = rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  await atDetachWrite.promise
  assert.deepEqual(capsDuringDetachWrite, ['guide'], 'live memory never exposes uncommitted detach during disk I/O')

  // Concurrent unrelated rt.save() queues behind the failing detach write.
  rt.state.prefs.unrelated = 'persisted'
  const concurrentSave = rt.save()
  failDetachWrite.resolve()

  await assert.rejects(detaching, /synthetic EIO/)
  await concurrentSave
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'], 'memory keeps the attachment after failed detach')
  assert.deepEqual(stateFile(env.home).bots.chief.capabilities, ['guide'], 'concurrent rt.save() did not flush uncommitted detach to disk')
  assert.equal(stateFile(env.home).prefs.unrelated, 'persisted', 'concurrent rt.save() still landed its own change')
})

test('#2576 P1-3 lock takeover adopting external state rejects required save instead of reporting changed: true', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  assert.deepEqual(stateFile(env.home).bots.chief.capabilities, ['guide'])

  // Another process modifies state.json (keeping guide attached) and removes state.lock.
  const external = stateFile(env.home)
  external.revision = 900
  external.prefs = { ...external.prefs, externalMarker: 'from-other-host' }
  writeFileSync(join(env.home, 'state.json'), JSON.stringify(external))
  rmSync(join(env.home, 'state.lock'))

  // A required detach must reject when lock reclaim adopts external state, never
  // resolving with changed: true while both memory and disk still have guide.
  await assert.rejects(
    rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief'),
    error => error?.code === 'ELOCKLOST' && /external team state/i.test(error.message),
  )
  assert.equal(rt.state.prefs.externalMarker, 'from-other-host', 'external state was adopted in memory')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'], 'adopted memory still has guide attached')
  assert.deepEqual(stateFile(env.home).bots.chief.capabilities, ['guide'], 'disk still has guide attached')

  // Direct non-transactional rt.save({ required: true }) also rejects when a lock
  // takeover adopts external state.
  const external2 = stateFile(env.home)
  external2.revision = 901
  external2.prefs = { ...external2.prefs, externalMarker: 'second-external' }
  writeFileSync(join(env.home, 'state.json'), JSON.stringify(external2))
  rmSync(join(env.home, 'state.lock'))
  rt.state.prefs.lostLocalEdit = true
  await assert.rejects(
    rt.save({ required: true }),
    error => error?.code === 'ELOCKLOST' && /external team state/i.test(error.message),
  )
  assert.equal(rt.state.prefs.externalMarker, 'second-external', 'second external state adopted')
  assert.equal(rt.state.prefs.lostLocalEdit, undefined, 'superseded local edit was not falsely confirmed')
  assert.equal(stateFile(env.home).prefs.externalMarker, 'second-external', 'disk keeps second external state')
})

test('#2553 P1-4 maskHiddenTools retries after total enumerable failure and after partial PTC group failure', async t => {
  await t.test('enumerable host: total restrict() failure retries on next pass without duplicating succeeded masks', async t => {
    const tools = {
      register: () => () => {},
      restrict: () => () => {},
      guard: () => () => {},
      getAll: () => [
        { name: 'ask_user_question', description: '', parameters: {} },
        { name: 'subagent', description: '', parameters: {} },
      ],
    }
    const env = setup({ tools })
    t.after(env.stop)
    await env.rt.load()
    const agent = env.agentOf('chief')
    const originalRestrict = agent.ctx.tools.restrict
    let fail = true
    agent.ctx.tools.restrict = filter => {
      if (fail) throw new Error('transient restrict failure')
      return originalRestrict(filter)
    }

    // First pass: every restrict() throws, so nothing may be marked masked.
    assert.throws(() => env.rt.hideBotUnusedTools(agent), /transient restrict failure/)
    assert.equal(env.record.registrations.length, 0, 'no private tools mounted before isolation succeeds')
    assert.equal(env.record.restrictions.length, 0, 'nothing restricted while restrict throws')

    // Second pass: restrict recovers -> both hidden tools are masked.
    fail = false
    env.rt.hideBotUnusedTools(agent)
    const denied = env.record.restrictions.flatMap(entry => entry.deny)
    assert.ok(denied.includes('ask_user_question'), 'ask_user_question masked on retry')
    assert.ok(denied.includes('subagent'), 'subagent masked on retry')

    // Third pass: already-masked tools are not re-restricted redundantly.
    const countAfterMask = env.record.restrictions.length
    env.rt.hideBotUnusedTools(agent)
    assert.equal(env.record.restrictions.length, countAfterMask, 'already-masked hidden tools are not restricted twice')
  })

  await t.test('PTC non-enumerable host: partial group failure retries only the failed group via reapplyToolMasks', async t => {
    const tools = {
      register: () => () => {},
      restrict: () => () => {},
      guard: () => () => {},
      getAll: () => [{ name: 'run_code', description: 'PTC transport', parameters: {} }],
    }
    const env = setup({ tools })
    t.after(env.stop)
    await env.rt.load()
    const agent = env.agentOf('chief')
    const originalRestrict = agent.ctx.tools.restrict
    let failDelegation = true
    agent.ctx.tools.restrict = filter => {
      if (failDelegation && (filter.deny ?? []).some(name => name === 'subagent' || name === 'workflow')) {
        throw new Error('delegation group unavailable yet')
      }
      return originalRestrict(filter)
    }

    // First pass: group 0 (ask_user_question + goals) succeeds; group 1 (delegation) fails.
    env.rt.hideBotUnusedTools(agent)
    const firstDenied = env.record.restrictions.flatMap(entry => entry.deny)
    assert.ok(firstDenied.includes('ask_user_question'), 'first group landed')
    assert.ok(!firstDenied.includes('subagent'), 'failed delegation group did not land')

    // Delegation group becomes restrictable; reapplyToolMasks retries only unmasked tools.
    failDelegation = false
    const beforeRetry = env.record.restrictions.length
    env.rt.reapplyToolMasks()
    const retryDenied = env.record.restrictions.slice(beforeRetry).flatMap(entry => entry.deny)
    assert.ok(retryDenied.includes('subagent'), 'failed delegation group retried and masked')
    assert.ok(!retryDenied.includes('ask_user_question'), 'already-masked group is not duplicated')
  })
})

test('#2553 toolSchemasOf detaches parameters even when structuredClone throws on non-cloneable fields', () => {
  const parameters = {
    type: 'object',
    properties: { query: { type: 'string' } },
    helper: () => 'not cloneable',
  }
  const ctx = { tools: { getAll: () => [{ name: 'search', description: 'Search', parameters }] } }
  const schemas = toolSchemasOf(ctx, { id: 'a' })
  assert.equal(schemas?.length, 1)
  assert.notEqual(schemas[0].parameters, parameters, 'parameters is detached even after structuredClone throws')
  assert.deepEqual(schemas[0].parameters, { type: 'object', properties: { query: { type: 'string' } } })
  parameters.properties.query.type = 'number'
  assert.equal(schemas[0].parameters.properties.query.type, 'string', 'mutations to host parameters never leak')
})


// ---------------------------------------------------------------------------
// Review round 2b — Bot deletion orphan cleanup, PTC approval structure, prefix masks
// ---------------------------------------------------------------------------

test('#2576 R2b Bot deletion orphan cleanup serializes behind an in-flight attach', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'orphan', kind: 'mcp', transport: 'stdio', command: 'node', args: [], env: {} }, { botId: 'worker' })
  await rt.changeCapabilityAttachment('attach', { name: 'orphan', bot: 'worker' }, 'chief')
  assert.deepEqual(rt.state.bots.worker.capabilities, ['orphan'])

  const statePath = join(env.home, 'state.json')
  const atAttachWrite = Promise.withResolvers()
  const releaseAttachWrite = Promise.withResolvers()
  let gated = false
  const restore = patchFsp('writeFile', original => async (path, ...args) => {
    if (!gated && String(path).startsWith(`${statePath}.`)) {
      gated = true
      atAttachWrite.resolve()
      await releaseAttachWrite.promise
    }
    return original(path, ...args)
  })
  t.after(() => {
    releaseAttachWrite.resolve()
    restore()
  })

  // The attach enters its required write first. Bot deletion reaches orphan
  // cleanup while that write is still in flight; the cleanup must queue behind
  // the attach instead of deleting the capability out from under it.
  const attaching = rt.changeCapabilityAttachment('attach', { name: 'orphan', bot: 'chief' }, 'chief')
  await atAttachWrite.promise
  const cleanupReached = Promise.withResolvers()
  const realDeleteSegmentNotes = rt.deleteSegmentNotes
  rt.deleteSegmentNotes = (ids) => {
    cleanupReached.resolve()
    return realDeleteSegmentNotes(ids)
  }
  env.ctx.workspaceRegistry = { archiveSession: async () => {} }
  const deleting = rt.deleteBot('worker')
  await cleanupReached.promise
  releaseAttachWrite.resolve()

  const [attachResult, deleteResult] = await Promise.allSettled([attaching, deleting])
  assert.equal(attachResult.status, 'fulfilled', `attach failed: ${attachResult.reason?.message}`)
  assert.equal(deleteResult.status, 'fulfilled', `delete failed: ${deleteResult.reason?.message}`)
  assert.deepEqual(rt.state.bots.chief.capabilities, ['orphan'], 'chief keeps the committed attach')
  assert.equal(rt.state.bots.worker, undefined, 'worker is deleted')
  assert.notEqual(rt.state.capabilities.items.orphan, undefined, 'a capability another Bot now uses is not orphaned')
  const saved = stateFile(env.home)
  assert.deepEqual(saved.bots.chief.capabilities, ['orphan'], 'disk keeps the committed attach')
  assert.notEqual(saved.capabilities.items.orphan, undefined, 'disk has no dangling capability reference')
})



// ---------------------------------------------------------------------------
// PR #2624 Devin P1 — DSH 0.2.3-alpha.3 PTC registry output contract and
// binding discovery through `registered(name, scope)`
// ---------------------------------------------------------------------------

test('#2553 toolSchemasByName resolves registrations through registered() on DSH 0.2.3, preferring it over the root-entry get()', () => {
  // DSH 0.2.3-alpha.3 semantics: tools.get(name, scope) resolves only entries of
  // the scope's selected root (a PTC root: only run_code); the scope's
  // registrations — the program bindings — resolve through registered(name, scope).
  const scheduleDef = { name: 'schedule_list', description: 'List scheduled tasks', parameters: { type: 'object' } }
  const tools = {
    get: name => (name === 'run_code' ? { name: 'run_code', description: 'PTC', parameters: {} } : undefined),
    registered: name => (name === 'schedule_list' ? scheduleDef : undefined),
  }
  const schemas = toolSchemasByName({ tools }, { id: 'a' }, new Set(['schedule_list', 'run_code_x']))
  assert.deepEqual(schemas?.map(schema => schema.name), ['schedule_list'], 'registered() resolves a binding the root get() cannot see')
  assert.equal(schemas[0].description, 'List scheduled tasks')

  // Without registered() (DSH up to 0.2.2), get() is itself the registration lookup.
  const legacy = toolSchemasByName({ tools: { get: name => (name === 'schedule_list' ? scheduleDef : undefined) } }, { id: 'a' }, ['schedule_list'])
  assert.deepEqual(legacy?.map(schema => schema.name), ['schedule_list'], 'legacy get() lookup still resolves registrations')
})

test('#2553 toolSchemasByName keeps scope restrictions through registered(): a denied inherited tool reads as absent', () => {
  const tools = {
    // registered() applies the scope chain: the Bot's restriction on the
    // inherited scheduling tool hides it exactly as on native roots.
    registered: (name, scope) => (scope?.denied?.has(name) ? undefined : ({ name, description: name, parameters: {} })),
  }
  const schemas = toolSchemasByName({ tools }, { id: 'a', denied: new Set(['schedule_list']) }, new Set(['schedule_list', 'message_bot']))
  assert.deepEqual(schemas?.map(schema => schema.name), ['message_bot'], 'a restricted inherited binding is not offered to the bridge')
})


test('#2553 P1b DSH 0.2.3-alpha.3 root: inherited scheduling tools enter the local-agent bridge catalog through registered()', async t => {
  const env = setup({
    tools: {
      register: () => () => {},
      restrict: () => () => {},
      guard: () => () => {},
      // alpha.3 PTC root: bulk enumeration serves only the program entry.
      getAll: () => [{ name: 'run_code', description: 'PTC transport', parameters: {} }],
      // alpha.3 semantics: get() resolves root entries only — never bindings.
      get: name => (name === 'run_code' ? { name: 'run_code', description: 'PTC transport', parameters: {} } : undefined),
    },
  })
  t.after(env.stop)
  await env.rt.load()
  const agent = env.agentOf('chief')
  // The Bot's scope inherits the host's scheduling registrations; registered()
  // resolves them as the scope sees them, restrictions applied.
  const inherited = new Map([
    ['schedule_list', { name: 'schedule_list', description: 'List scheduled tasks', parameters: { type: 'object' } }],
    ['schedule_create', { name: 'schedule_create', description: 'Create a scheduled task', parameters: { type: 'object' } }],
    ['message_bot', { name: 'message_bot', description: 'Message a Bot', parameters: { type: 'object' } }],
  ])
  agent.ctx.tools = {
    ...agent.ctx.tools,
    getAll: () => [{ name: 'run_code', description: 'PTC transport', parameters: {} }],
    get: name => (name === 'run_code' ? { name: 'run_code', parameters: {} } : undefined),
    registered: name => inherited.get(name),
  }
  const schemas = toolSchemasByName(agent.ctx, agent, new Set(['schedule_list', 'message_bot', 'approve_agent_action']))
  assert.deepEqual(
    schemas?.map(schema => schema.name).sort(),
    ['message_bot', 'schedule_list'],
    'an inherited scheduling tool the root cannot enumerate is discovered as a program binding',
  )
})
