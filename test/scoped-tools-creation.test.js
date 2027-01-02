import { Context } from '@deepseek-ai/cordis'
import { SystemInputRequest as CuaSystemInputRequest } from '@deepseek-ai/dsh-cua/protocol'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createTestAgent, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { z } from 'zod'
import { createRuntime } from '../index.js'
import { GROUP_ONLY_TOOLS, TASK_HIDDEN_TEAM_TOOLS, TEAM_TOOLS as CORE_TOOLS, VAULT_SHELL_TOOL } from '../src/host/constants.js'
import { fakeContext } from './fake-ctx.js'
import { BUILTIN_PACKS } from '../src/host/builtin-packs.js'

// tools.js keeps the DSH names a Bot Session never serves in one place; the
// assemble must add none of them.
const HIDDEN = ['ask_user_question', 'subagent', 'list_subagent_models', 'send_message']
const TEAM_TOOLS = [...CORE_TOOLS, 'skill', 'read_document', 'web_search', 'web_fetch', 'job_list', 'job_output', 'job_kill']

// A Bot-owned Session gets its Agent before ds-bot records the owner, so the
// scoped show_view and the hidden-tool restrict used to wait for a later
// resolveAgent that a held kickoff never ran. These tests drive each creation
// path with another plugin's global show_view already in place and check the
// Agent's own tool list before its first step.
const TEAM = {
  version: 1,
  mainBotIds: ['a'],
  workspaceId: 'w1',
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: {
    r1: { id: 'r1', name: 'Ops', members: ['a', 'b'], mode: 'admin', admin: 'a', named: true, sessions: {}, log: [], seq: 0, seen: {} },
  },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
}

let rt
const start = (team = TEAM, services = {}, globals = [], shared = {}) => {
  const home = shared.home ?? mkdtempSync(join(tmpdir(), 'ds-bot-scoped-'))
  if (shared.home === undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  // `scoped` and `restricted` model each Session's own tool layer, and
  // `liveAgents` the DSH registry: shared across two runtimes they keep a
  // Session's Agent alive through a disable and re-enable.
  const scoped = shared.scoped ?? []
  const restricted = shared.restricted ?? []
  const liveAgents = shared.liveAgents ?? new Map()
  services.agents ??= { list: () => [...liveAgents.values()], get: id => liveAgents.get(id) }
  if (services.schedule) {
    services.agents.withoutInitiator = fn => fn()
    services.sessions = { flush: async () => {} }
    services.sessionPersistence = { stat: async () => undefined }
  }
  const ctx = fakeContext({ services })
  // Another plugin's global show_view, in place before ds-bot loads.
  ctx.tools.register({ name: 'show_view', description: 'global', execute: async () => 'global' })
  for (const tool of globals) ctx.tools.register(tool)
  // DSH refuses a second global registration of one name — the throw that killed
  // ds-bot's boot in #703 — so the fake refuses the same way.
  const plainRegister = ctx.tools.register.bind(ctx.tools)
  ctx.tools.register = (tool) => {
    if (ctx.registeredTools.has(tool.name)) throw new Error(`tool "${tool.name}" is already registered`)
    return plainRegister(tool)
  }
  let sessions = 0
  const agentOf = (sessionId) => {
    const held = liveAgents.get(sessionId)
    if (held !== undefined) return held
    const nextStep = []
    const nextTurn = []
    const agent = {
      id: sessionId,
      session: { id: sessionId, header: { cwd: workspace }, requestHeader: () => undefined, deriveMessages: () => [] },
      ctx: {
        tools: {
          register: (tool) => {
            const entry = { sessionId, name: tool.name, tool }
            scoped.push(entry)
            // DSH's disposer unregisters; the fake drops the record.
            return () => { const at = scoped.indexOf(entry); if (at !== -1) scoped.splice(at, 1) }
          },
          restrict: (filter) => {
            const entry = { sessionId, deny: filter.deny ?? [] }
            restricted.push(entry)
            return () => { const at = restricted.indexOf(entry); if (at !== -1) restricted.splice(at, 1) }
          },
        },
        effect: execute => (typeof execute === 'function' ? execute() : undefined),
        on: () => () => {},
      },
      status: 'idle',
      followup() {},
      steer() {},
      inject() {},
      send(message, target) {
        ;(target === 'next-turn' ? nextTurn : nextStep).push(message)
      },
      cancel() {},
      async whenIdle() {},
      async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
      inbox: {
        nextStep,
        nextTurn,
        prepend(target, message) { ;(target === 'next-turn' ? nextTurn : nextStep).unshift(message) },
        append(target, message) { ;(target === 'next-turn' ? nextTurn : nextStep).push(message) },
        remove(id) {
          for (const list of [nextStep, nextTurn]) {
            const at = list.findIndex(message => message.id === id)
            if (at !== -1) { list.splice(at, 1); return true }
          }
          return false
        },
      },
    }
    liveAgents.set(sessionId, agent)
    return agent
  }
  // ask_user_question is served, so the deny list is not empty in a Bot scope;
  // a Session's own registrations join its list and shadow globals of one name,
  // as DSH's scope view does.
  ctx.tools.getAll = (agent) => {
    const view = new Map()
    for (const name of ['ask_user_question', 'show_view']) view.set(name, { name })
    for (const entry of scoped.filter(entry => entry.sessionId === agent?.id)) {
      view.set(entry.name, { name: entry.name, description: entry.tool.description, parameters: entry.tool.parameters })
    }
    return [...view.values()]
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: workspace } : undefined),
      list: () => [{ id: 'w1', path: workspace }],
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      events: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  // Sessions named in shared.live get their Agent into the registry before the
  // runtime and its first load — the state a restart leaves behind (#826).
  for (const liveId of shared.live ?? []) agentOf(liveId)
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  rt = createRuntime(ctx, { home })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const emit = (id, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, data })
    }
  }
  const agentCreated = async (sessionId) => {
    for (const listener of ctx.listeners.get('agent/created') ?? []) await listener({ agent: agentOf(sessionId) })
  }
  const tool = (name, args, sessionId, exec = {}) =>
    rt.teamTools.find(d => d.name === name).execute(args, { agent: agentOf(sessionId), name, callId: 'c1', ...exec })
  const unload = () => ctx.dispose()
  const stop = async () => {
    await unload()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, call, tool, emit, agentCreated, agentOf, scoped, restricted, home, unload, stop }
}

const until = async (check, ms = 3000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('until: the condition did not hold')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

const hasShowView = (host, id) => host.scoped.some(entry => entry.sessionId === id && entry.name === 'show_view')
const denied = (host, id) => host.restricted.some(entry => entry.sessionId === id && entry.deny.includes('ask_user_question'))
const scopedNames = (host, id) => host.scoped.filter(entry => entry.sessionId === id).map(entry => entry.name)

test('a Bot assembly can omit sections and tools without per-Agent hooks', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  const perAgentFilterHooks = []
  const toolsCreated = host.ctx.listeners.get('agent/created').find(fn => String(fn).includes('hideBotUnusedTools(agent)'))
  for (const id of ['a', 'b']) {
    const agent = host.agentOf(id)
    agent.ctx.on = (name) => {
      if (name === 'llm/stream' || name === 'system-prompt/assemble') perAgentFilterHooks.push({ id, name })
      return () => {}
    }
    await toolsCreated({ agent })
  }
  assert.deepEqual(perAgentFilterHooks, [])
  const listener = host.ctx.listeners.get('system-prompt/assemble').find(fn => fn.name === 'scopeTeamTools')
  assert.ok(listener)
  assert.deepEqual(await listener({}, { agent: host.agentOf('a') }, async () => ({})), {})
  const sample = () => ({
    sections: [{ name: 'team:policy' }, { name: 'tool:create_bot' }, { name: 'keep' }],
    tools: [{ name: 'subagent' }, { name: 'create_bot' }, { name: 'list_bots' }],
  })
  const mainResult = await listener({}, { agent: host.agentOf('a') }, async () => sample())
  assert.deepEqual(mainResult, {
    sections: [{ name: 'tool:create_bot' }, { name: 'keep' }],
    tools: [{ name: 'create_bot' }, { name: 'list_bots' }],
  })
  const botResult = await listener({}, { agent: host.agentOf('b') }, async () => sample())
  assert.deepEqual(botResult, {
    sections: [{ name: 'keep' }],
    tools: [{ name: 'list_bots' }],
  })
  const plainInput = sample()
  assert.equal(await listener({}, { agent: host.agentOf('plain') }, async () => plainInput), plainInput)
  const noAgentInput = sample()
  assert.equal(await listener({}, {}, async () => noAgentInput), noAgentInput)
})

test('team-admin filtering preserves other tools and sessions, including empty and sessionless requests', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  const names = BUILTIN_PACKS['team-admin'].tools
  assert.deepEqual(names, ['create_bot', 'stop_bot', 'create_group', 'delete_group'])
  const filter = rt.botModelServices.listeners.get('llm/stream').find(fn => fn.name === 'filterBuiltinTools')
  assert.ok(filter)
  rt.ctx.llm.stream = options => filter(options, () => options)
  for (const id of ['a', 'b', 'plain']) await host.agentCreated(id)
  const available = ['update_bot', 'update_group', 'list_bot_models', 'list_bots', 'save_capability', 'schedule_create', 'group_goal']
  const allTools = [...names, ...available].map(name => ({ name }))
  for (const sessionId of ['a', 'b', 'plain', undefined]) {
    const options = sessionId === undefined ? { tools: allTools } : { sessionId, tools: allTools }
    const result = filter(options, () => options)
    assert.deepEqual(result.tools.map(tool => tool.name), sessionId === 'b' ? available : allTools.map(tool => tool.name))
  }
  for (const empty of [{}, { tools: [] }, { sessionId: 'b', tools: [] }]) assert.equal(filter(empty, () => empty), empty)
})

function attachHostBuiltinFilters(root, host) {
  root.on('session/event', host.ctx.listeners.get('session/event').find(listener => listener.name === 'freezeBuiltinPacks'))
  root.on('llm/stream', rt.botModelServices.listeners.get('llm/stream').find(listener => listener.name === 'filterBuiltinTools'))
  root.on('system-prompt/assemble', host.ctx.listeners.get('system-prompt/assemble').find(listener => listener.name === 'scopeTeamTools'))
  rt.ctx.llm.stream = options => root.llm.stream(options)
}

for (const main of [false, true]) {
  for (const group of [false, true]) {
    test(`real DSH ${group ? 'group' : 'own-chat'} turn freezes team-admin during ${main ? 'demotion' : 'promotion'}`, async (t) => {
      const team = structuredClone(TEAM)
      team.rooms.r1.sessions = { a: 'ga', b: 'gb' }
      const botId = main ? 'a' : 'b'
      team.bots[botId].dshAccess = { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:flip_role'] }
      const host = start(team)
      t.after(host.stop)
      await host.call('state', {})
      rt.toolSources = name => (name === 'flip_role' ? [{ pluginId: 'test-flip', version: '1.0.0', tool: name }] : undefined)
      rt.state.bots[botId].grantRecords = [{ id: 'dsh:tool:flip_role', kind: 'tool', identity: (await import('../src/host/grant-records.js')).grantIdentity(rt, 'dsh:tool:flip_role') }]
      rt.state.bots[botId].pendingLegacyIds = []
      const id = group ? `g${botId}` : botId
      const root = new Context()
      t.after(() => root.fiber.dispose())
      await mountAgentLoopTestDependencies(root)
      const seen = []
      class Adapter extends LlmAdapter {
        async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100000 } } }
        async *stream(options) {
          seen.push(options.tools.map(tool => tool.name))
          if (seen.length === 1) {
            yield { type: 'tool-call-delta', index: 0, id: 'flip', name: 'flip_role', argumentsDelta: '{}' }
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'flip', name: 'flip_role', arguments: '{}' } }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
          } else yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      root.llm.registerAdapter(['role-test'], new Adapter())
      await mountAgentLoopTestHarness(root)
      attachHostBuiltinFilters(root, host)
      const agent = await createTestAgent(root, SessionId(id), { provider: 'role-test', model: 'test' })
      await host.ctx.listeners.get('agent/created').find(listener => String(listener).includes('hideBotUnusedTools(agent)'))({ agent })
      const message = text => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
      agent.ctx.tools.register({ name: 'flip_role', description: 'Change role', parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'string' }, render: () => [] },
        execute() {
          rt.state.mainBotIds = main ? ['b'] : ['a', 'b']
          agent.followup(message('queued next turn'))
          return 'changed'
        },
      })
      agent.followup(message('first turn'))
      await agent.whenIdle()
      assert.equal(seen.length, 3)
      for (const [index, tools] of seen.entries()) {
        for (const name of BUILTIN_PACKS['team-admin'].tools) assert.equal(tools.includes(name), index < 2 ? main : !main, `${name} at request ${index}`)
        for (const name of ['update_bot', 'update_group', 'list_bot_models']) assert.ok(tools.includes(name), `${name} stays available at request ${index}`)
        assert.ok(tools.includes('list_bots'))
        assert.ok(tools.includes('save_capability'))
      }
    })
  }
}

test("an upgraded team's Main Bot keeps team-admin while an ordinary Bot's Agent is live", async (t) => {
  const team = structuredClone(TEAM)
  for (const bot of Object.values(team.bots)) {
    delete bot.sessionId
    delete bot.segments
    Object.assign(bot, { capabilities: [], packs: [] })
  }
  const host = start(team)
  t.after(host.stop)
  await host.call('state', {})
  const root = new Context()
  t.after(() => root.fiber.dispose())
  await mountAgentLoopTestDependencies(root)
  const offered = new Map()
  class Adapter extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100000 } } }
    async *stream(options) {
      offered.set(String(options.sessionId), options.tools.map(tool => tool.name).filter(name => BUILTIN_PACKS['team-admin'].tools.includes(name)))
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['role-test'], new Adapter())
  await mountAgentLoopTestHarness(root)
  attachHostBuiltinFilters(root, host)
  const created = host.ctx.listeners.get('agent/created').find(listener => String(listener).includes('hideBotUnusedTools(agent)'))
  const agents = {}
  for (const id of ['a', 'b']) {
    agents[id] = await createTestAgent(root, SessionId(id), { provider: 'role-test', model: 'test' })
    await created({ agent: agents[id] })
  }
  for (const id of ['a', 'b']) {
    agents[id].followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }))
    await agents[id].whenIdle()
  }
  assert.deepEqual(offered.get('a').toSorted(), [...BUILTIN_PACKS['team-admin'].tools].sort())
  assert.deepEqual(offered.get('b'), [])
})

test('Main Bot keeps team-admin across switched parts and background tasks while ordinary Bots are live', async (t) => {
  const team = structuredClone(TEAM)
  team.bots.a.sessionId = 'a-cur'
  team.bots.a.segments = [{ sessionId: 'a', endedAt: 1 }]
  const host = start(team)
  t.after(host.stop)
  await host.call('state', {})
  rt.state.bots.a.tasks = [{ id: 't1', title: 'Work', status: 'running', sessionId: 'a-task', segments: [], startedAt: 2, updatedAt: 2 }]
  await rt.save()
  const root = new Context()
  t.after(() => root.fiber.dispose())
  await mountAgentLoopTestDependencies(root)
  const offered = new Map()
  class Adapter extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100000 } } }
    async *stream(options) {
      const key = options.sessionId === undefined ? 'sessionless' : String(options.sessionId)
      offered.set(key, (options.tools ?? []).map(tool => tool.name).filter(name => BUILTIN_PACKS['team-admin'].tools.includes(name)))
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['role-test'], new Adapter())
  await mountAgentLoopTestHarness(root)
  attachHostBuiltinFilters(root, host)
  const created = host.ctx.listeners.get('agent/created').find(listener => String(listener).includes('hideBotUnusedTools(agent)'))
  const addedFilterHooks = []
  root.on('internal/listener', (name) => {
    if (name === 'llm/stream' || name === 'system-prompt/assemble') addedFilterHooks.push(name)
  })
  const agents = {}
  for (const id of ['a-cur', 'a-task', 'b']) {
    agents[id] = await createTestAgent(root, SessionId(id), { provider: 'role-test', model: 'test' })
    await created({ agent: agents[id] })
  }
  assert.deepEqual(addedFilterHooks, [], 'creating Bot Agents adds no per-Agent llm/stream or system-prompt/assemble hooks')
  for (const id of ['a-cur', 'a-task', 'b']) {
    agents[id].followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }))
    await agents[id].whenIdle()
  }
  for await (const chunk of root.llm.stream({
    provider: 'role-test',
    model: 'test',
    messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'aux' }] })],
    tools: BUILTIN_PACKS['team-admin'].tools.map(name => ({ name, description: name, parameters: { type: 'object', properties: {} } })),
  })) void chunk
  const expected = [...BUILTIN_PACKS['team-admin'].tools].sort()
  assert.deepEqual(offered.get('a-cur').toSorted(), expected)
  assert.deepEqual(offered.get('a-task').toSorted(), expected)
  assert.deepEqual(offered.get('b'), [])
  assert.deepEqual(offered.get('sessionless').toSorted(), expected)
})

test('team tools retry without a step, without registering successful tools twice', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  const agent = host.agentOf('a')
  const register = agent.ctx.tools.register
  agent.ctx.tools.register = undefined
  await host.agentCreated('a')
  let refused = false
  agent.ctx.tools.register = tool => {
    if (tool.name === 'list_bots' && !refused) { refused = true; throw new Error('not ready') }
    return register(tool)
  }
  await until(() => scopedNames(host, 'a').includes('list_bots'), 5000)
  const mainExpected = TEAM_TOOLS.filter(name => !['read_browser', 'open_browser', 'web_search', 'web_fetch', 'group_relay', 'group_schedule_create', 'schedule_script', VAULT_SHELL_TOOL].includes(name))
  for (const name of mainExpected) assert.equal(scopedNames(host, 'a').filter(n => n === name).length, 1)
})

// #3097: a name another scope already holds cannot be freed by waiting, so it must not keep the
// retry timer alive. The next prompt assembly tries again once that scope lets go.
test('a tool another scope already holds does not keep the retry timer running', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const agent = host.agentOf('a')
  const register = agent.ctx.tools.register
  let attempts = 0
  agent.ctx.tools.register = () => {
    attempts++
    throw new Error('tool "list_bots" is already registered')
  }
  agent.ctx.effect = execute => { execute() }
  await host.agentCreated('a')
  const initial = attempts
  assert.ok(initial > 0, 'the first pass tried to register')
  for (let i = 0; i < 10; i++) t.mock.timers.tick(1000)
  assert.equal(attempts, initial * 2, 'one retry, then the timer stays off')

  // The next assembly is what picks the tool up once the other scope lets go.
  agent.ctx.tools.register = register
  await host.agentCreated('a')
  assert.equal(scopedNames(host, 'a').includes('list_bots'), true, 'a later assembly registers it')
})

test('team tool retries stop at a bound and are cleaned up with their scope', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const agent = host.agentOf('a')
  let attempts = 0
  agent.ctx.tools.register = () => { attempts++; throw new Error('unavailable') }
  const agentDisposers = []
  agent.ctx.effect = execute => { agentDisposers.push(execute()) }
  await host.agentCreated('a')
  const initial = attempts
  for (let i = 0; i < 10; i++) t.mock.timers.tick(1000)
  assert.ok(attempts > initial)
  const exhausted = attempts
  assert.equal(exhausted, initial * 6)
  t.mock.timers.tick(60_000)
  assert.equal(attempts, exhausted)
  for (const dispose of agentDisposers) dispose?.()
  const other = host.agentOf('b')
  const otherDisposers = []
  other.ctx.effect = execute => { otherDisposers.push(execute()) }
  other.ctx.tools.register = () => { attempts++; throw new Error('unavailable') }
  await host.agentCreated('b')
  for (const dispose of otherDisposers) dispose?.()
  const disposed = attempts
  t.mock.timers.tick(1000)
  assert.equal(attempts, disposed)
  const room = host.agentOf('r1')
  room.ctx.tools.register = () => { attempts++; throw new Error('unavailable') }
  await host.agentCreated('r1')
  await host.unload()
  const unloaded = attempts
  t.mock.timers.tick(60_000)
  assert.equal(attempts, unloaded)
})

test('a Bot Session gets its eligible team tools in its own scope', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  await host.agentCreated('a')
  const expected = [...TEAM_TOOLS, 'private_worker'].filter(name => !['read_browser', 'open_browser', 'web_search', 'web_fetch', 'group_relay', 'group_schedule_create', 'schedule_script', VAULT_SHELL_TOOL].includes(name)).sort()
  assert.deepEqual(scopedNames(host, 'a').sort(), expected)
})

test('a Session ds-bot does not own sees none of the team tools', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  await host.agentCreated('plain1')
  assert.deepEqual(scopedNames(host, 'plain1'), [])
  // Nothing of the team's reaches the global layer a plain session reads; the
  // only team-named global is another plugin's show_view.
  const leaked = [...host.ctx.registeredTools.keys()].filter(name => TEAM_TOOLS.includes(name))
  assert.deepEqual(leaked, ['show_view'])
  assert.equal(host.ctx.registeredTools.get('show_view').description, 'global')
})

test("a group's own Session is scoped to group_relay alone", async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  await host.agentCreated('r1')
  assert.deepEqual(scopedNames(host, 'r1'), ['group_relay'])
})

test("a Bot Session receives memory_list alongside another plugin's global recall", async (t) => {
  // #703: a same-named global tool from another plugin must not fail apply(),
  // and inside a Bot Session ds-bot's memory_list is served separately.
  const host = start(TEAM, {}, [{ name: 'recall', description: 'foreign recall', execute: async () => 'foreign' }])
  t.after(host.stop)
  assert.equal(host.ctx.registeredTools.get('recall').description, 'foreign recall')
  await host.call('state', {})
  await host.agentCreated('a')
  const memoryList = host.scoped.find(entry => entry.sessionId === 'a' && entry.name === 'memory_list')
  assert.match(String(memoryList?.tool?.description), /^List the Auto-Memory index/)
  assert.equal(host.scoped.find(entry => entry.sessionId === 'a' && entry.name === 'bot_recall'), undefined)
})

test('a Bot made without a model has the scoped tools before its first step', async (t) => {
  const host = start({ ...TEAM, rooms: {} })
  t.after(host.stop)
  const created = await host.call('create-bot', { name: 'Solo' })
  assert.equal(created.ok, true)
  const id = created.value.id
  assert.ok(hasShowView(host, id), 'the Bot scope has ds-bot\'s show_view over the global one')
  assert.ok(denied(host, id), 'the blocking question tool is denied')
})

test('a group Session made for a member has the scoped tools before its first step', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  const stop = new AbortController()
  t.after(() => stop.abort())
  // Plain message in admin mode goes to Chief (admin), whose coordinator scope blocks shell tools.
  host.emit('r1', 'user/message', { content: [{ type: 'text', text: 'launch moved' }], source: { kind: 'user' } })
  void host.tool('group_relay', {}, 'r1', { callId: 'r1', signal: stop.signal }).catch(() => {})
  await until(() => hasShowView(host, 's1'), 5000)
  assert.equal(scopedNames(host, 's1').includes(VAULT_SHELL_TOOL), false, 'Chief coordinator group scope blocks vault shell')
  assert.ok(denied(host, 's1'), 'the blocking question tool is denied in the group scope')

  // Mentioning ordinary member Writer creates its group Session with VAULT_SHELL_TOOL before its first step.
  const hostWriter = start()
  t.after(hostWriter.stop)
  await hostWriter.call('state', {})
  const stopWriter = new AbortController()
  t.after(() => stopWriter.abort())
  hostWriter.emit('r1', 'user/message', { content: [{ type: 'text', text: '@Writer launch moved' }], source: { kind: 'user' } })
  void hostWriter.tool('group_relay', {}, 'r1', { callId: 'r1', signal: stopWriter.signal }).catch(() => {})
  await until(() => hasShowView(hostWriter, 's1'), 5000)
  assert.ok(scopedNames(hostWriter, 's1').includes(VAULT_SHELL_TOOL))
  assert.ok(denied(hostWriter, 's1'), 'the blocking question tool is denied in the ordinary member group scope')
})

test('a fresh part Session has the scoped tools before its first step', async (t) => {
  const project = mkdtempSync(join(tmpdir(), 'ds-bot-scoped-proj-'))
  const host = start({ ...TEAM, rooms: {} }, {
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
    approval: { request: async () => 'allowed-once' },
  })
  t.after(async () => {
    await host.stop()
    rmSync(project, { recursive: true, force: true, maxRetries: 5 })
  })
  await host.call('state', {})
  host.agentOf('b').status = 'running'
  assert.equal((await host.call('update-bot', { id: 'b', workDir: project })).ok, true)
  // The next step sees the folder change and switches to a fresh part.
  const preStep = host.ctx.listeners.get('agent/pre-step').at(-1)
  const answer = await preStep(
    { agent: host.agentOf('b'), messages: [{ role: 'user', content: [{ type: 'text', text: 'go on' }], source: { kind: 'user' } }], step: 2, signal: AbortSignal.timeout(60_000) },
    async () => 'next',
  )
  assert.deepEqual(answer, { kind: 'reject' })
  await until(() => hasShowView(host, 's1'), 5000)
  assert.ok(denied(host, 's1'), 'the blocking question tool is denied in the fresh part')
})

test('a Session ds-bot does not own keeps only the global show_view', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  await host.agentCreated('plain1')
  assert.ok(!hasShowView(host, 'plain1'), 'no scoped show_view shadows the global one')
  assert.ok(!host.restricted.some(entry => entry.sessionId === 'plain1'), 'no restrict applies outside the team')
})

test("a deleted Bot's Session keeps none of the scope when it is adopted as a plain one", async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  await host.agentCreated('b')
  assert.ok(hasShowView(host, 'b'))
  assert.ok(denied(host, 'b'))
  assert.equal((await host.call('delete-bot', { id: 'b' })).ok, true)
  assert.deepEqual(scopedNames(host, 'b'), [])
  assert.equal(host.restricted.some(entry => entry.sessionId === 'b'), false)
  // Bots may not adopt a native Session. Resolving the unowned Session from
  // the host afterwards must not bring the team tools back either.
  assert.equal((await host.call('add-agent', {})).ok, false)
  assert.equal((await host.call('agent-adopt', { agentId: 'native', sessionId: 'b' })).ok, false)
  await host.agentCreated('b')
  assert.deepEqual(scopedNames(host, 'b'), [])
  assert.equal(host.restricted.some(entry => entry.sessionId === 'b'), false)
})

test('a member who leaves the group loses the scoped tools', async (t) => {
  const team = {
    ...TEAM,
    bots: { ...TEAM.bots, c: { id: 'c', name: 'Scout', role: 'Scout', sessionId: 'c', createdAt: 3 } },
    rooms: { r1: { ...TEAM.rooms.r1, members: ['a', 'b', 'c'], sessions: { b: 'sb' } } },
  }
  const host = start(team)
  t.after(host.stop)
  await host.call('state', {})
  await host.agentCreated('sb')
  assert.ok(hasShowView(host, 'sb'))
  assert.ok(denied(host, 'sb'))
  assert.equal((await host.call('update-room', { id: 'r1', remove: ['b'] })).ok, true)
  assert.deepEqual(scopedNames(host, 'sb'), [])
  assert.equal(host.restricted.some(entry => entry.sessionId === 'sb'), false)
  // Resolving the archived Session again does not bring the tools back.
  await host.agentCreated('sb')
  assert.deepEqual(scopedNames(host, 'sb'), [])
})

test('a deleted group loses its relay scope', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  await host.agentCreated('r1')
  assert.deepEqual(scopedNames(host, 'r1'), ['group_relay'])
  assert.equal((await host.call('delete-room', { id: 'r1' })).ok, true)
  assert.deepEqual(scopedNames(host, 'r1'), [])
})

test('a Session that becomes a Bot\'s again gets the scope back', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  await host.agentCreated('b')
  assert.ok(hasShowView(host, 'b'))
  assert.equal((await host.call('delete-bot', { id: 'b' })).ok, true)
  assert.deepEqual(scopedNames(host, 'b'), [])
  // A Bot record naming the Session again — here written directly, the way an
  // adopted state could carry it — serves the tools again.
  rt.state.bots.b = { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 }
  await rt.save()
  await host.agentCreated('b')
  assert.ok(hasShowView(host, 'b'))
})

// public#1508: a connector MCP tool whose property is a union with no type of its own
// made Moonshot/KIMI refuse every turn, while other providers accepted it. The step's
// assemble hands connector schemas on plain; other tools keep the schema they had.

// #826: after a DSH restart the creation path can miss a live Agent and nothing
// scoped it again, so the Session ran its requests without the team tools. The
// step's assemble scopes an owned Session the creation path missed and adds the
// names the request list was already built without.
const assemble = (host, agent, assembly = { tools: [], sections: [] }) => {
  const listener = host.ctx.listeners.get('system-prompt/assemble')
    .find(listener => /scopeTeamTools/.test(String(listener)))
  return listener(assembly, { agent, signal: AbortSignal.timeout(60_000) }, async () => assembly)
}

test("a group Session the creation path missed is scoped at the step's assemble", async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  // The Agent is live but agent/created never ran for it and no save re-synced
  // the scopes — the state a restart left the reporter's group in.
  const agent = host.agentOf('r1')
  const assembled = await assemble(host, agent, { tools: [{ name: 'read' }], sections: [] })
  assert.deepEqual(scopedNames(host, 'r1'), ['group_relay'])
  assert.deepEqual(assembled.tools.map(tool => tool.name), ['read', 'group_relay'])
})

test("a Bot's own Session the creation path missed gets the whole scope at the assemble", async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  const agent = host.agentOf('a')
  const assembled = await assemble(host, agent, { tools: [{ name: 'read' }], sections: [] })
  const expected = [...TEAM_TOOLS, 'private_worker'].filter(name => !['read_browser', 'open_browser', 'web_search', 'web_fetch', 'group_relay', 'group_schedule_create', 'schedule_script', VAULT_SHELL_TOOL].includes(name)).sort()
  assert.deepEqual(scopedNames(host, 'a').sort(), expected)
  assert.deepEqual(assembled.tools.map(tool => tool.name).sort(), expected)
  // The hidden DSH tools are masked and filtered as on the creation path: none
  // of their names joined the list the assemble added.
  assert.ok(denied(host, 'a'), 'the blocking question tool is denied')
  assert.ok(!HIDDEN.some(name => assembled.tools.some(tool => tool.name === name)))
  // Ordinary Bot without skills still filters 'skill' out at assemble.
  const assembledB = await assemble(host, host.agentOf('b'), { tools: [{ name: 'read' }], sections: [] })
  assert.ok(scopedNames(host, 'b').includes('skill'))
  assert.equal(assembledB.tools.some(tool => tool.name === 'skill'), false)
  assert.ok(!HIDDEN.some(name => assembledB.tools.some(tool => tool.name === name)))
})

test('the assemble registers nothing twice in an already scoped Session', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  await host.agentCreated('a')
  const before = scopedNames(host, 'a')
  const assembly = { tools: [], sections: [] }
  assert.equal(await assemble(host, host.agentOf('a'), assembly), assembly)
  assert.deepEqual(scopedNames(host, 'a'), before)
})

test('the assemble passes an unowned Session through unchanged', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  const assembly = { tools: [{ name: 'read' }], sections: [] }
  assert.equal(await assemble(host, host.agentOf('plain1'), assembly), assembly)
  assert.deepEqual(scopedNames(host, 'plain1'), [])
})

test('a Session the load itself scoped still gets its tools into the step\'s list', async (t) => {
  // The restart case of #826: the Agent was already live when the runtime's
  // first load scoped it — the names were never on a collected tool list, so
  // the assemble must still add them to this step's.
  const host = start(TEAM, {}, [], { live: ['r1'] })
  t.after(host.stop)
  const assembled = await assemble(host, host.agentOf('r1'), { tools: [{ name: 'read' }], sections: [] })
  assert.deepEqual(scopedNames(host, 'r1'), ['group_relay'])
  assert.deepEqual(assembled.tools.map(tool => tool.name), ['read', 'group_relay'])
})

test('a hybrid group Session keeps run_code and receives its native relay schema', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  const assembled = await assemble(host, host.agentOf('r1'), { tools: [{ name: 'read' }, { name: 'run_code' }], sections: [] })
  assert.deepEqual(assembled.tools.map(tool => tool.name), ['read', 'run_code', 'group_relay'])
})

test('a PTC group Session gets its relay scoped but keeps run_code alone in the list', async (t) => {
  // A group made under the PTC preset relays through run_code; adding the scoped
  // group_relay to the list would make the hook pick the call it cannot declare.
  const host = start()
  t.after(host.stop)
  const agent = host.agentOf('r1')
  const assembly = { tools: [{ name: 'run_code' }], sections: [] }
  assert.equal(await assemble(host, agent, assembly), assembly)
  assert.deepEqual(scopedNames(host, 'r1'), ['group_relay'])
})

test('a same-named global in the list is replaced by the scoped schema', async (t) => {
  // Another plugin's global show_view was collected for the request; the scoped
  // one that shadows it at execution replaces its schema in the list.
  const host = start()
  t.after(host.stop)
  const agent = host.agentOf('a')
  const assembled = await assemble(host, agent, { tools: [{ name: 'show_view', description: 'global' }], sections: [] })
  const named = assembled.tools.filter(tool => tool.name === 'show_view')
  assert.equal(named.length, 1)
  assert.notEqual(named[0].description, 'global')
})

test('the assemble adds the recovered names once, not on every step', async (t) => {
  const host = start()
  t.after(host.stop)
  const agent = host.agentOf('r1')
  const first = await assemble(host, agent, { tools: [{ name: 'read' }], sections: [] })
  assert.deepEqual(first.tools.map(tool => tool.name), ['read', 'group_relay'])
  const second = { tools: [{ name: 'read' }], sections: [] }
  assert.equal(await assemble(host, agent, second), second)
})

test('removeTeamTool still unloads other live Bots when one disposer throws', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  await host.agentCreated('a')
  await host.agentCreated('b')
  const agentA = host.agentOf('a')
  const origRegister = agentA.ctx.tools.register
  agentA.ctx.tools.register = (tool) => {
    const dispose = origRegister(tool)
    if (tool.name !== 'dummy_disposable_tool') return dispose
    return () => { dispose(); throw new Error('already disposed') }
  }
  const dummy = { name: 'dummy_disposable_tool', description: 'test', parameters: {}, output: { schema: {}, render: () => [] }, execute: async () => '' }
  rt.addTeamTool(dummy)
  assert.equal(scopedNames(host, 'a').includes('dummy_disposable_tool'), true)
  assert.equal(scopedNames(host, 'b').includes('dummy_disposable_tool'), true)
  rt.removeTeamTool('dummy_disposable_tool')
  assert.equal(scopedNames(host, 'a').includes('dummy_disposable_tool'), false)
  assert.equal(scopedNames(host, 'b').includes('dummy_disposable_tool'), false)
})

test('a live Bot Session gets its team tools back after a disable and re-enable', async (t) => {
  // A hot reload lifts the scope of Agents that are still live, and
  // agent/created does not fire again: the sync at the next load must scope
  // them before their next request.
  const shared = { scoped: [], restricted: [], liveAgents: new Map() }
  const first = start(TEAM, {}, [], shared)
  shared.home = first.home
  t.after(first.unload)
  await first.call('state', {})
  await first.agentCreated('a')
  assert.ok(hasShowView(first, 'a'))
  assert.ok(denied(first, 'a'))
  await first.unload()
  assert.deepEqual(scopedNames(first, 'a'), [])
  assert.equal(denied(first, 'a'), false)
  const second = start(TEAM, {}, [], shared)
  t.after(second.stop)
  await second.call('state', {})
  assert.ok(hasShowView(second, 'a'), 'the scoped team tools are back')
  assert.ok(denied(second, 'a'), 'the blocking question tool is denied again')
})


test('the real DSH loop normalizes connector parameters after tool assembly', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  await host.agentCreated('a')
  rt.hasBotCapabilityTool = (id, name) => id === 'a' && name === 'mcp__drupal__entity_list'
  const root = new Context()
  t.after(() => root.fiber.dispose())
  await mountAgentLoopTestDependencies(root)
  let seen
  class Adapter extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100000 } } }
    async *stream(options) { seen = options; yield { type: 'finish', reason: { kind: 'stop' } } }
  }
  root.llm.registerAdapter(['schema-test'], new Adapter())
  root.on('llm/stream', rt.botModelServices.listeners.get('llm/stream').find(listener => /plainConnectorSchemas/.test(String(listener))))
  rt.ctx.llm.stream = options => root.llm.stream(options)
  root.tools.register({ name: 'mcp__drupal__entity_list', description: 'List entities',
    parameters: { type: 'object', properties: { sort_order: { oneOf: [{ type: 'string' }, { type: 'null' }], enum: ['ASC', 'DESC', null] } } },
    output: { schema: { type: 'string' }, render: () => [] }, execute: async () => '',
  })
  await mountAgentLoopTestHarness(root)
  const agent = await createTestAgent(root, SessionId('a'), { provider: 'schema-test', model: 'test' })
  const idle = new Promise(resolve => {
    const off = root.on('agent/status', ({ agent: subject, status }) => { if (subject === agent && status === 'idle') { off(); resolve() } })
  })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }))
  await idle
  assert.deepEqual(seen.tools.find(tool => tool.name === 'mcp__drupal__entity_list').parameters.properties.sort_order, { type: 'string', enum: ['ASC', 'DESC'] })
})

test('the real DSH loop strips recursive $ref/$defs from cua, Notion MCP, and built-in tool schemas before llm/stream (#2657)', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.call('state', {})
  const root = new Context()
  t.after(() => root.fiber.dispose())
  await mountAgentLoopTestDependencies(root)
  let seen
  class Adapter extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100000 } } }
    async *stream(options) { seen = options; yield { type: 'finish', reason: { kind: 'stop' } } }
  }
  root.llm.registerAdapter(['schema-test'], new Adapter())
  const listener = rt.botModelServices.listeners.get('llm/stream').find(fn => /plainConnectorSchemas/.test(String(fn)))
  root.on('llm/stream', listener)
  rt.ctx.llm.stream = options => root.llm.stream(options)

  const cuaParameters = { ...z.record(z.string(), z.json()).parse(z.toJSONSchema(CuaSystemInputRequest)), type: 'object' }
  const notionParameters = {
    type: 'object',
    $defs: {
      Filter: {
        type: 'object',
        properties: {
          property: { type: 'string' },
          and: { type: 'array', items: { $ref: '#/$defs/Filter' } },
        },
      },
    },
    properties: {
      data_source_id: { type: 'string' },
      filter: { $ref: '#/$defs/Filter' },
    },
    required: ['data_source_id'],
  }
  const plainReadParameters = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
  root.tools.register({
    name: 'cua', description: 'Computer Use', parameters: cuaParameters,
    output: { schema: { type: 'string' }, render: () => [] }, execute: async () => '',
  })
  root.tools.register({
    name: 'mcp__notion__notion-query-data-sources', description: 'Query Notion', parameters: notionParameters,
    output: { schema: { type: 'string' }, render: () => [] }, execute: async () => '',
  })
  root.tools.register({
    name: 'read_plain_probe', description: 'Plain probe', parameters: plainReadParameters,
    output: { schema: { type: 'string' }, render: () => [] }, execute: async () => '',
  })
  for (const tool of rt.teamTools) {
    if (!tool?.name || tool.name === 'show_view') continue
    root.tools.register({
      name: tool.name,
      description: tool.description ?? tool.name,
      parameters: tool.parameters ?? { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: () => [] },
      execute: async () => '',
    })
  }
  await mountAgentLoopTestHarness(root)
  await host.agentCreated('b')
  rt.hasBotCapabilityTool = (id, name) => id === 'b' && ['cua', 'mcp__notion__notion-query-data-sources', 'read_plain_probe'].includes(name)
  const agent = await createTestAgent(root, SessionId('b'), { provider: 'schema-test', model: 'gemini-4' })
  const idle = new Promise(resolve => {
    const off = root.on('agent/status', ({ agent: subject, status }) => { if (subject === agent && status === 'idle') { off(); resolve() } })
  })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }))
  await idle

  assert.ok(seen?.tools?.length > 0, 'tools reached llm/stream')
  for (const tool of seen.tools) {
    const serialized = JSON.stringify(tool.parameters)
    assert.equal(serialized.includes('"$ref"'), false, `${tool.name} has no $ref`)
    assert.equal(serialized.includes('"$defs"'), false, `${tool.name} has no $defs`)
    assert.equal(serialized.includes('"definitions"'), false, `${tool.name} has no definitions`)
  }
  const cua = seen.tools.find(tool => tool.name === 'cua')
  assert.equal(cua.parameters.oneOf.length, cuaParameters.oneOf.length, 'cua keeps every operation branch')
  const setValue = cua.parameters.oneOf.find(branch => branch.properties?.method?.const === 'setValue')
  assert.ok(Array.isArray(setValue.properties.params.properties.value.anyOf), 'cua setValue.value inlines z.json()')
  const notion = seen.tools.find(tool => tool.name === 'mcp__notion__notion-query-data-sources')
  assert.equal(notion.parameters.type, 'object')
  assert.deepEqual(notion.parameters.properties.filter, {})
})



test('role and context tool pruning adapts across groupless/group, Main/Worker, packs, and task transitions', async (t) => {
  const team = {
    ...structuredClone(TEAM),
    rooms: {},
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
      c: { id: 'c', name: 'Scout', role: 'Scout', sessionId: 'c', createdAt: 3 },
    },
  }
  const host = start(team, { schedule: { edit() {} } })
  t.after(host.stop)
  await until(() => rt.teamTools.some(def => def.name === 'schedule_create'))
  await host.call('state', {})
  for (const id of ['a', 'b', 'c']) await host.agentCreated(id)

  // 1) Main Bot in a 0-group, 0-pack team keeps create_group + create_bot + stop_bot + update_bot
  // and external run management tools, while pruning group-only tools, delete_group, group_relay, and catalog pack tools.
  const mainZero = scopedNames(host, 'a')
  for (const keep of ['create_group', 'create_bot', 'stop_bot', 'update_bot', 'save_capability', 'delete_capability', 'list_external_runs', 'cancel_external_run', 'resolve_external_input']) {
    assert.equal(mainZero.includes(keep), true, `Main Bot must keep ${keep}`)
  }
  for (const drop of ['group_relay', 'delete_group', ...GROUP_ONLY_TOOLS]) {
    assert.equal(mainZero.includes(drop), false, `0-group Main Bot must prune ${drop}`)
  }

  // 2) Worker (non-Main, non-external) in 0 groups keeps update_bot (self-edit/workDir) and capability tools,
  // while pruning team-admin tools, external manage tools, group-only tools, group_relay, and catalog pack tools.
  const workerZero = scopedNames(host, 'b')
  for (const keep of ['update_bot', 'save_capability', 'delete_capability', 'list_bot_models', 'delegate_work']) {
    assert.equal(workerZero.includes(keep), true, `Worker must keep ${keep}`)
  }
  for (const drop of ['group_relay', ...BUILTIN_PACKS['team-admin'].tools, 'list_external_runs', 'cancel_external_run', 'resolve_external_input', ...GROUP_ONLY_TOOLS]) {
    assert.equal(workerZero.includes(drop), false, `Groupless non-external Worker must prune ${drop}`)
  }

  // 2b) Enabling externalAccess on Worker exposes the self-scoped external manage tools in its own chat.
  rt.state.bots.b.externalAccess = true
  rt.refreshToolScopeForSession?.('b')
  for (const name of ['list_external_runs', 'cancel_external_run', 'resolve_external_input']) {
    assert.equal(scopedNames(host, 'b').includes(name), true, `External-access Worker must expose ${name} in own chat`)
  }
  delete rt.state.bots.b.externalAccess
  rt.refreshToolScopeForSession?.('b')

  // 3) Main Bot creates the first group -> Main Bot and added Workers gain group tools on sync.
  const createdRoom = await host.tool('create_group', { members: ['Writer', 'Scout'], name: 'Ops' }, 'a')
  assert.match(createdRoom, /Created group "Ops"/)
  const roomId = Object.keys(rt.state.rooms)[0]
  rt.state.rooms[roomId].sessions ??= {}
  rt.state.rooms[roomId].sessions.b = 'group-b'
  await rt.save()
  await host.agentCreated('group-b')
  assert.equal(scopedNames(host, 'group-b').includes('group_schedule_create'), true, 'A group member session can schedule posts')
  for (const name of [...GROUP_ONLY_TOOLS, 'delete_group']) {
    assert.equal(scopedNames(host, 'a').includes(name), name !== 'group_schedule_create', `Main Bot own-chat scope: ${name}`)
  }
  for (const name of GROUP_ONLY_TOOLS) {
    assert.equal(scopedNames(host, 'b').includes(name), name !== 'group_schedule_create', `Worker own-chat scope: ${name}`)
  }
  for (const name of BUILTIN_PACKS['team-admin'].tools) {
    assert.equal(scopedNames(host, 'b').includes(name), false, `Worker must still hide ${name} after joining a group`)
  }

  // 4) Removing Worker from its last group prunes the group-only tools again.
  assert.equal((await host.call('update-room', { id: roomId, remove: ['b'] })).ok, true)
  for (const name of GROUP_ONLY_TOOLS) {
    assert.equal(scopedNames(host, 'b').includes(name), false, `Worker leaving last group must prune ${name}`)
  }

  // 5) Deleting the last group prunes group-only tools + delete_group from Main Bot while keeping create_group.
  assert.equal((await host.call('delete-room', { id: roomId })).ok, true)
  assert.equal(scopedNames(host, 'a').includes('create_group'), true, 'Main Bot must keep create_group after deleting last group')
  for (const name of [...GROUP_ONLY_TOOLS, 'delete_group']) {
    assert.equal(scopedNames(host, 'a').includes(name), false, `Main Bot must prune ${name} when zero groups remain`)
  }

  // 6) Catalog pack tools (use_pack/drop_pack) were removed; flat skills attach directly.
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Docs' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'b')
  assert.equal(scopedNames(host, 'b').includes('use_pack'), false)
  assert.equal(scopedNames(host, 'b').includes('drop_pack'), false)
  await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'b')

  // 7) Promoting Worker via set-main is refused; team-admin tools stay hidden.
  assert.equal((await host.call('set-main', { id: 'b', main: true })).ok, false)
  for (const name of ['create_bot', 'stop_bot', 'create_group']) {
    assert.equal(scopedNames(host, 'b').includes(name), false, `Worker must stay non-Main and hide ${name}`)
  }
})

test('real DSH ReactLoopAgent: background tasks prune task-blocked tools (team + global) while keeping defense-in-depth guards, and mid-turn state changes preserve KV cache until turn end', async (t) => {
  const team = {
    ...structuredClone(TEAM),
    rooms: {},
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
    },
  }
  const host = start(team)
  t.after(host.stop)
  await host.call('state', {})
  rt.state.bots.b.tasks = [
    { id: 'k_own', title: 'Own task', status: 'running', sessionId: 'b-task', segments: [], startedAt: 2, updatedAt: 2 },
    { id: 'k_grp', title: 'Group task', roomId: 'r-temp', status: 'running', sessionId: 'b-gtask', segments: [], startedAt: 3, updatedAt: 3 },
    { id: 'k_fork', title: 'Forked task', status: 'running', sessionId: 'b-fork-task', forkedPrefixSessionId: 'b-fork-task', cacheAffinityId: 'b', segments: [], startedAt: 4, updatedAt: 4 },
    { id: 'k_grp_fork', title: 'Forked group task', roomId: 'r-temp', status: 'running', sessionId: 'b-gfork-task', forkedPrefixSessionId: 'b-gfork-task', cacheAffinityId: 'g-b', segments: [], startedAt: 4, updatedAt: 4 },
    { id: 'k_handoff', title: 'Handoff task', origin: 'fg-handoff', status: 'running', sessionId: 'b-handoff-task', segments: [], startedAt: 5, updatedAt: 5 },
    { id: 'k_bot_handoff', title: 'Fresh peer task', origin: 'bot-handoff', status: 'running', sessionId: 'b-peer-task', segments: [], startedAt: 5, updatedAt: 5 },
    { id: 'k_rotated', title: 'Rotated forked task', status: 'running', sessionId: 'b-fork-seg2', forkedPrefixSessionId: 'b-fork-seg1', cacheAffinityId: 'b', segments: [{ sessionId: 'b-fork-seg1', endedAt: 5 }], startedAt: 6, updatedAt: 6 },
  ]
  await rt.save()

  const root = new Context()
  t.after(() => root.fiber.dispose())
  await mountAgentLoopTestDependencies(root)
  // Register global DSH tools that background tasks must mask (schedule_create, schedule_edit, browser_handoff).
  for (const name of ['schedule_create', 'schedule_edit', 'browser_handoff']) {
    root.tools.register({
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: () => [] },
      execute: async () => 'ok',
    })
  }
  host.ctx.tools.getAll = agent => root.tools.getAll(agent)

  const seenBySession = new Map()
  class Adapter extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } } }
    async *stream(options) {
      const sid = String(options.sessionId)
      const list = seenBySession.get(sid) ?? []
      list.push((options.tools ?? []).map(tool => tool.name))
      seenBySession.set(sid, list)
      if (sid === 'b' && list.length === 1) {
        yield { type: 'tool-call-delta', index: 0, id: 'mutate', name: 'mutate_mid_turn', argumentsDelta: '{}' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'mutate', name: 'mutate_mid_turn', arguments: '{}' } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (sid === 'a' && list.length === 1) {
        yield { type: 'tool-call-delta', index: 0, id: 'mkgrp', name: 'create_group', argumentsDelta: JSON.stringify({ members: ['Writer'], name: 'Launch' }) }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'mkgrp', name: 'create_group', arguments: JSON.stringify({ members: ['Writer'], name: 'Launch' }) } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['prune-test'], new Adapter())
  await mountAgentLoopTestHarness(root)
  attachHostBuiltinFilters(root, host)
  const created = host.ctx.listeners.get('agent/created').find(listener => String(listener).includes('hideBotUnusedTools(agent)'))

  // 1) Own-chat background task & group background task on real ReactLoopAgent.
  for (const sid of ['b-task', 'b-gtask', 'b-fork-task', 'b-gfork-task', 'b-handoff-task', 'b-peer-task', 'b-fork-seg2']) {
    const agent = await createTestAgent(root, SessionId(sid), { provider: 'prune-test', model: 'test' })
    await created({ agent })
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'run task' }] }))
    await agent.whenIdle()
  }
  const ownTaskTools = seenBySession.get('b-task')[0]
  const grpTaskTools = seenBySession.get('b-gtask')[0]
  const forkedTaskTools = seenBySession.get('b-fork-task')[0]
  const forkedGrpTaskTools = seenBySession.get('b-gfork-task')[0]
  const handoffTaskTools = seenBySession.get('b-handoff-task')[0]
  const peerTaskTools = seenBySession.get('b-peer-task')[0]
  const rotatedTaskTools = seenBySession.get('b-fork-seg2')[0]
  for (const blocked of [...TASK_HIDDEN_TEAM_TOOLS, 'schedule_create', 'schedule_edit', 'group_relay']) {
    assert.equal(ownTaskTools.includes(blocked), false, `own-chat task must prune ${blocked}`)
    assert.equal(grpTaskTools.includes(blocked), false, `group task must prune ${blocked}`)
    assert.equal(peerTaskTools.includes(blocked), false, `fresh non-fork bot-handoff task must prune ${blocked}`)
    assert.equal(rotatedTaskTools.includes(blocked), false, `rotated segment must prune ${blocked}`)
  }
  assert.equal(ownTaskTools.includes('delegate_work'), true, 'own-chat task keeps delegate_work')
  assert.equal(grpTaskTools.includes('delegate_work'), false, 'group task prunes delegate_work')
  assert.equal(ownTaskTools.includes('read_own_chat'), true, 'own-chat task keeps read_own_chat')

  // Forked and foreground-handoff tasks preserve the parent's tool prefix (no tool-removal KV reset)
  // while still blocking execution of foreground-only tools via defense-in-depth guards.
  // A forked group task keeps prepare_ds_bot_issue hidden to match its parent group session prefix.
  // Unowned global schedule_create/schedule_edit remain masked even on prefix-preserving tasks,
  // while non-conflicting optional global tools follow the owning Bot's inherit policy.
  for (const isolated of ['schedule_create', 'schedule_edit']) {
    for (const list of [forkedTaskTools, handoffTaskTools, forkedGrpTaskTools]) assert.equal(list.includes(isolated), false, `no inherited ${isolated}`)
  }
  for (const list of [forkedTaskTools, handoffTaskTools, forkedGrpTaskTools]) assert.equal(list.includes('browser_handoff'), false, 'unselected global tool stays masked on tasks')
  for (const kept of TASK_HIDDEN_TEAM_TOOLS) {
    if (kept === 'browser_handoff') continue // No private browser provider in this fixture.
    assert.equal(forkedTaskTools.includes(kept), true, `forked task must preserve ${kept} for KV cache prefix`)
    assert.equal(handoffTaskTools.includes(kept), true, `fg-handoff task must preserve ${kept} for KV cache prefix`)
    if (kept === 'prepare_ds_bot_issue') {
      assert.equal(forkedGrpTaskTools.includes(kept), false, 'forked group task must keep prepare_ds_bot_issue hidden like parent group session')
    } else {
      assert.equal(forkedGrpTaskTools.includes(kept), true, `forked group task must preserve ${kept} for KV cache prefix`)
    }
  }
  assert.equal(forkedGrpTaskTools.includes('delegate_work'), true, 'forked group task preserves parent delegate_work schema')
  assert.equal(rt.cacheAffinityOf('b-fork-task'), 'b')
  assert.equal(rt.cacheAffinityOf('b-gfork-task'), 'g-b')
  assert.equal(rt.cacheAffinityOf('b-peer-task'), undefined, 'non-fork bot-handoff task must not inherit cache affinity')
  assert.equal(rt.cacheAffinityOf('b-fork-seg2'), undefined, 'rotated segment must drop stale cache affinity')
  const forkSchedGuards = host.ctx.guards.map(fn => fn({ agent: { id: 'b-fork-task' }, name: 'schedule_create', arguments: {} })).filter(Boolean)
  assert.ok(forkSchedGuards.some(msg => /Background tasks cannot create or change schedules/.test(msg)))

  // Defense-in-depth: guard & execute() refusals remain intact even though schemas are pruned.
  const taskGuards = host.ctx.guards.map(fn => fn({ agent: { id: 'b-task' }, name: 'schedule_create', arguments: {} })).filter(Boolean)
  assert.ok(taskGuards.some(msg => /Background tasks cannot create or change schedules/.test(msg)))

  // 2) KV-cache stability mid-turn: Worker starts groupless & packless; mid-turn tool adds a room
  // and attaches a catalog pack; Step 2 of Turn 1 MUST see the exact same frozen tool set as Step 1,
  // and Turn 2 MUST see the newly unlocked group + catalog pack tools!
  rt.toolSources = name => (name === 'mutate_mid_turn' ? [{ pluginId: 'test-mutate', version: '1.0.0', tool: name }] : undefined)
  rt.state.bots.b.dshAccess = { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:mutate_mid_turn'] }
  rt.state.bots.b.grantRecords = [{ id: 'dsh:tool:mutate_mid_turn', kind: 'tool', identity: (await import('../src/host/grant-records.js')).grantIdentity(rt, 'dsh:tool:mutate_mid_turn') }]
  rt.state.bots.b.pendingLegacyIds = []
  await rt.save()
  const workerAgent = await createTestAgent(root, SessionId('b'), { provider: 'prune-test', model: 'test' })
  await created({ agent: workerAgent })
  workerAgent.ctx.tools.register({
    name: 'mutate_mid_turn',
    description: 'Mutate group & pack eligibility mid-turn',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: () => [] },
    async execute() {
      rt.state.rooms.r9 = { id: 'r9', name: 'LiveRoom', members: ['a', 'b'], mode: 'admin', admin: 'a', named: true, sessions: {}, log: [], seq: 0, seen: {} }
      rt.state.bots.b.packs = ['demo-pack']
      await rt.save()
      workerAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'next turn' }] }))
      return 'mutated'
    },
  })
  workerAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'turn 1' }] }))
  await workerAgent.whenIdle()
  const workerSteps = seenBySession.get('b')
  assert.equal(workerSteps.length, 3, 'expected 2 steps in Turn 1 + 1 step in Turn 2')
  assert.deepEqual(workerSteps[1], workerSteps[0], 'Step 2 of Turn 1 must keep the exact same tool list (KV cache stable)')
  assert.equal(workerSteps[0].includes('post_to_group'), false)
  assert.equal(workerSteps[0].includes('use_pack'), false)
  assert.equal(workerSteps[2].includes('post_to_group'), true, 'Turn 2 must unlock group tools after turn/end sync')
  assert.equal(workerSteps[2].includes('use_pack'), false, 'use_pack is permanently removed')

  // 3) Main Bot creating the very first group mid-turn immediately unlocks post_to_group on Step 2!
  delete rt.state.rooms.r9
  await rt.save()
  const chiefAgent = await createTestAgent(root, SessionId('a'), { provider: 'prune-test', model: 'test' })
  await created({ agent: chiefAgent })
  chiefAgent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'make first group' }] }))
  await chiefAgent.whenIdle()
  const chiefSteps = seenBySession.get('a')
  assert.equal(chiefSteps.length, 2)
  assert.equal(chiefSteps[0].includes('create_group'), true)
  assert.equal(chiefSteps[0].includes('post_to_group'), false, 'Step 1 has 0 groups so post_to_group is pruned')
  assert.equal(chiefSteps[1].includes('post_to_group'), true, 'Step 2 immediately unlocks post_to_group after create_group succeeds')
})





