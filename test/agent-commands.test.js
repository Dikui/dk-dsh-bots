import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { createScope } from '@deepseek-ai/dsh-scope'
import { install } from '../src/host/agent-commands.js'

// A small host `commands` registry with the same contract the real one gives the
// shield: global definitions, per-agent scoped definitions that shadow them, a merged
// list(agent), find/execute, and a `commands/change` event on every registration.
function world({ config = {}, onRegister } = {}) {
  let dshRuns = 0
  const global = new Map()
  const scoped = new Map()
  const listeners = new Map()
  const agents = []
  const emit = (event, payload) => { for (const listener of listeners.get(event) ?? []) listener(payload) }
  const notify = () => emit('commands/change', {})
  const effective = (sessionId) => {
    const map = new Map(global)
    for (const [name, definition] of scoped.get(sessionId) ?? []) map.set(name, definition)
    return map
  }
  const registerGlobal = (name) => {
    global.set(name, { name, description: `global ${name}`, handler: () => { dshRuns += 1; return { kind: 'success', text: 'DSH ran' } } })
    notify()
  }
  const registerScoped = (sessionId, name, handler = () => ({ kind: 'success', text: `scoped ${name}` })) => {
    const map = scoped.get(sessionId) ?? new Map()
    if (map.has(name)) throw new Error(`command "${name}" is already registered in this scope`)
    map.set(name, { name, description: `scoped ${name}`, handler })
    scoped.set(sessionId, map)
    notify()
    return () => { map.delete(name); notify() }
  }
  const service = {
    list: agent => [...effective(agent.session.id).values()].sort((a, b) => (a.name < b.name ? -1 : 1)),
    find: (agent, name) => effective(agent.session.id).get(name),
    async execute(agent, line) {
      const at = line.indexOf(' ')
      const name = (at === -1 ? line : line.slice(0, at)).replace(/^\//, '')
      const rawInput = at === -1 ? '' : line.slice(at)
      const definition = effective(agent.session.id).get(name)
      if (definition === undefined) return undefined
      return { result: await definition.handler({ rawInput }) }
    },
  }
  // The child context a plugin mounted under an agent's context gets. The shield reads
  // the service through reflection (`get`), as it does in the real host.
  const childOf = (sessionId) => {
    const commands = {
      list: agent => service.list(agent),
      find: (agent, name) => service.find(agent, name),
      register(definition) {
        onRegister?.(sessionId, definition)
        const map = scoped.get(sessionId) ?? new Map()
        if (map.has(definition.name)) throw new Error(`command "${definition.name}" is already registered in this scope`)
        map.set(definition.name, definition)
        scoped.set(sessionId, map)
        notify()
        return () => { map.delete(definition.name); notify() }
      },
    }
    return { commands, get: name => (name === 'commands' ? commands : undefined) }
  }
  const cleanups = []
  const ctx = {
    effect(run) { cleanups.push(run()) },
    on(event, listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
      return () => {}
    },
    get: name => (name === 'commands' ? service : name === 'agents' ? { list: () => agents } : undefined),
  }
  const saved = []
  const rt = {
    ctx,
    config,
    onSaved: listener => { saved.push(listener); return () => {} },
    saved,
    chatOwners: new Map(),
    rooms: new Map(),
    roomOf: id => rt.rooms.get(id),
    warn: (...args) => rt.warnings.push(args.join(' ')),
    warnings: [],
  }
  const agent = (sessionId) => {
    const entry = {
      session: { id: sessionId },
      ctx: {
        plugin(definition) {
          definition.apply(childOf(sessionId))
          return { dispose() { /* the agent scope disposes the fiber */ } }
        },
      },
    }
    agents.push(entry)
    return entry
  }
  return { cleanups, ctx, rt, service, registerGlobal, registerScoped, emit, agent, agents, runs: () => dshRuns }
}

test('the shield shadows conflicting DSH commands a Bot sees and passes safe plugin/host commands through', async () => {
  const w = world()
  install(w.rt)
  w.rt.chatOwners.set('a', 'a')
  w.registerGlobal('feedback')
  w.registerGlobal('plan')
  w.registerGlobal('compact')
  w.registerGlobal('goal')
  const a = w.agent('a')
  w.emit('agent/created', { agent: a })

  assert.equal(w.service.find(a, 'compact').description, 'Not available in a Bot chat — use the Bot’s own controls')
  assert.equal(w.service.find(a, 'goal').description, 'Not available in a Bot chat — use the Bot’s own controls')
  assert.equal(w.service.find(a, 'plan').description, 'Not available in a Bot chat — use the Bot’s own controls')
  assert.equal(w.service.find(a, 'feedback').description, 'global feedback', 'safe non-conflicting command passes through')
  assert.equal(w.service.list(a).length, 4)
  const feedbackRes = await w.service.execute(a, '/feedback report')
  assert.equal(feedbackRes.result.kind, 'success')
  assert.equal(w.runs(), 1, 'safe DSH/plugin handler still runs')

  const planRes = await w.service.execute(a, '/plan 明天上线')
  assert.equal(planRes.result.kind, 'error')
  assert.match(planRes.result.text, /DSH \/plan command does not run in a Bot's chat/)
  assert.equal(w.runs(), 1, 'conflicting DSH /plan handler never ran')

  const compactRes = await w.service.execute(a, '/compact now')
  assert.equal(compactRes.result.kind, 'error')
  assert.match(compactRes.result.text, /DSH \/compact command does not run in a Bot's chat/)
  assert.equal(w.runs(), 1, 'conflicting DSH handler never ran')
})

test('one Bot\u2019s shadow stays out of another Bot\u2019s commands', async () => {
  const w = world()
  install(w.rt)
  w.rt.chatOwners.set('a', 'a').set('b', 'b')
  w.registerGlobal('goal')
  const a = w.agent('a')
  const b = w.agent('b')
  // Only a's agent is mounted, so only a is shadowed; b's scope is untouched.
  w.emit('agent/created', { agent: a })
  assert.match(w.service.find(a, 'goal').description, /Not available/)
  assert.equal(w.service.find(b, 'goal').description, 'global goal')
  const { result } = await w.service.execute(b, '/goal ship')
  assert.equal(result.kind, 'success')
  assert.equal(w.runs(), 1, 'the other Bot still runs the DSH command')
})

test('two mounted agents are both shielded, each with its own Session\u2019s refusal', async () => {
  const w = world()
  install(w.rt)
  w.rt.chatOwners.set('a', 'a')
  w.rt.rooms.set('r1', { id: 'r1' })
  w.registerGlobal('feedback')
  w.registerGlobal('plan')
  w.registerGlobal('goal')
  // Both agents arrive after install, like the second and later Bots in a running team:
  // the reflection (not `inject`) is what makes the second mount find the service too.
  const a = w.agent('a')
  const room = w.agent('r1')
  w.emit('agent/created', { agent: a })
  w.emit('agent/created', { agent: room })

  assert.match(w.service.find(a, 'goal').description, /Bot chat/)
  assert.match(w.service.find(a, 'plan').description, /Bot chat/)
  assert.equal(w.service.find(a, 'feedback').description, 'global feedback')
  assert.match(w.service.find(room, 'feedback').description, /group chat/)
  assert.match(w.service.find(room, 'plan').description, /group chat/)

  const fromBot = await w.service.execute(a, '/goal 明天上线')
  const fromGroup = await w.service.execute(room, '/goal 明天上线')
  const planFromBot = await w.service.execute(a, '/plan 明天上线')
  const planFromGroup = await w.service.execute(room, '/plan 明天上线')
  assert.equal(fromBot.result.kind, 'error')
  assert.equal(fromGroup.result.kind, 'error')
  assert.equal(planFromBot.result.kind, 'error')
  assert.equal(planFromGroup.result.kind, 'error')
  // Each shadow answers for its own Session: neither refusal leaks into the other's
  // surface, and no DSH handler ran for either agent.
  assert.match(fromBot.result.text, /Bot's chat/)
  assert.doesNotMatch(fromBot.result.text, /group chat/)
  assert.match(fromGroup.result.text, /group chat/)
  assert.doesNotMatch(fromGroup.result.text, /Bot's chat/)
  assert.match(planFromBot.result.text, /Bot's chat/)
  assert.doesNotMatch(planFromBot.result.text, /group chat/)
  assert.match(planFromGroup.result.text, /group chat/)
  assert.doesNotMatch(planFromGroup.result.text, /Bot's chat/)
  assert.equal(w.runs(), 0)
})

test('a group chat\u2019s own Session is covered and its /goal points at the group goal', async () => {
  const w = world()
  install(w.rt)
  w.rt.rooms.set('r1', { id: 'r1' })
  w.registerGlobal('goal')
  const room = w.agent('r1')
  w.emit('agent/created', { agent: room })
  assert.match(w.service.find(room, 'goal').description, /group chat/)
  const { result } = await w.service.execute(room, '/goal 明天上线')
  assert.equal(result.kind, 'error')
  assert.match(result.text, /Use the group Goal in the group details panel instead/)
  assert.equal(w.runs(), 0)
})

test('a conflicting command registered after the agent is covered by the next commands/change while safe plugin commands pass through', async () => {
  const w = world()
  install(w.rt)
  w.rt.chatOwners.set('a', 'a')
  w.registerGlobal('goal')
  const a = w.agent('a')
  w.emit('agent/created', { agent: a })
  w.registerGlobal('ralph')
  w.registerGlobal('open-artifacts:preview')
  assert.match(w.service.find(a, 'ralph').description, /Not available/)
  const ralphRes = await w.service.execute(a, '/ralph loop')
  assert.equal(ralphRes.result.kind, 'error')
  assert.equal(w.runs(), 0)

  const pluginRes = await w.service.execute(a, '/open-artifacts:preview report.html')
  assert.equal(pluginRes.result.kind, 'success')
  assert.equal(w.runs(), 1)
})

test('a Bot whose agent arrives before its state entry gets the shield on the next save', async () => {
  const w = world()
  install(w.rt)
  w.registerGlobal('compact')
  const a = w.agent('a')
  // The agent is created first, like a Bot created a moment ago: the state does not know
  // the chat yet, so the shield mounts and registers nothing.
  w.emit('agent/created', { agent: a })
  assert.equal(w.service.find(a, 'compact').description, 'global compact')
  // The Bot is saved; the shield re-checks and registers its shadows.
  w.rt.chatOwners.set('a', 'a')
  for (const listener of w.rt.saved) listener()
  assert.match(w.service.find(a, 'compact').description, /Not available/)
  const { result } = await w.service.execute(a, '/compact')
  assert.equal(result.kind, 'error')
  assert.equal(w.runs(), 0)
})

test('the shield switch turns it off and leaves the DSH commands alone', async () => {
  const w = world({ config: { commandShield: false } })
  install(w.rt)
  w.rt.chatOwners.set('a', 'a')
  w.registerGlobal('compact')
  const a = w.agent('a')
  w.emit('agent/created', { agent: a })
  assert.equal(w.service.find(a, 'compact').description, 'global compact')
  const { result } = await w.service.execute(a, '/compact')
  assert.equal(result.kind, 'success')
  assert.equal(w.runs(), 1)
})


test('unloading the plugin lifts commands from agents that stay alive', async () => {
  const w = world()
  install(w.rt)
  w.rt.chatOwners.set('a', 'a')
  w.registerGlobal('compact')
  const a = w.agent('a')
  w.emit('agent/created', { agent: a })
  assert.match(w.service.find(a, 'compact').description, /Not available/)
  for (const cleanup of w.cleanups) cleanup?.()
  assert.equal(w.service.find(a, 'compact').description, 'global compact')
  for (const saved of w.rt.saved) saved()
  assert.equal((await w.service.execute(a, '/compact')).result.kind, 'success')
})

test('same-scope commands keep their own handler without logging rt.warn across resyncs', async () => {
  const w = world()
  install(w.rt)
  w.rt.chatOwners.set('a', 'a')
  w.registerGlobal('goal')
  w.registerScoped('a', 'computer-use', () => ({ kind: 'success', text: 'computer-use ran' }))
  const a = w.agent('a')
  w.emit('agent/created', { agent: a })

  // Trigger repeated commands/change resyncs (including registering new global commands).
  w.registerGlobal('compact')
  w.registerGlobal('plugin-safe')
  w.emit('commands/change', {})
  w.emit('commands/change', {})

  assert.deepEqual(w.rt.warnings, [], 'expected same-scope collisions must not log rt.warn')
  assert.equal((await w.service.execute(a, '/computer-use')).result.text, 'computer-use ran')
  assert.equal((await w.service.execute(a, '/goal')).result.kind, 'error')
  assert.equal((await w.service.execute(a, '/compact')).result.kind, 'error')
  assert.equal((await w.service.execute(a, '/plugin-safe')).result.kind, 'success')
  assert.equal(w.runs(), 1)
})

test('unexpected registration failures warn once per session, command, and reason, and reset on recovery or unmount', () => {
  let failMessage = 'registry temporarily closed'
  const w = world({
    onRegister: (_sessionId, definition) => {
      if (definition.name === 'goal' && failMessage !== undefined) {
        throw new Error(failMessage)
      }
    },
  })
  install(w.rt)
  w.rt.chatOwners.set('a', 'a').set('b', 'b')
  w.registerGlobal('goal')
  w.registerGlobal('compact')

  const a = w.agent('a')
  w.emit('agent/created', { agent: a })
  assert.equal(w.rt.warnings.length, 1)
  assert.match(w.rt.warnings[0], /goal.*a.*registry temporarily closed/)

  // Repeated commands/change resyncs with the same error do not spam warnings.
  w.emit('commands/change', {})
  w.emit('commands/change', {})
  assert.equal(w.rt.warnings.length, 1)

  // A different session hitting the same unexpected error still warns once for that session.
  const b = w.agent('b')
  w.emit('agent/created', { agent: b })
  assert.equal(w.rt.warnings.length, 2)
  assert.match(w.rt.warnings[1], /goal.*b.*registry temporarily closed/)

  // A different failure reason for the same command warns once for each affected session.
  failMessage = 'command "goal" is already registered (for a per-agent variant, mount a command-injected plugin under that agent\'s `agent.ctx`)'
  w.emit('commands/change', {})
  assert.equal(w.rt.warnings.length, 4, 'global-layer collision is unexpected and must still warn')
  w.emit('commands/change', {})
  assert.equal(w.rt.warnings.length, 4, 'new reason is also deduplicated across subsequent resyncs')

  // Recovery clears dedupe state, so a future failure warns again.
  failMessage = undefined
  w.emit('commands/change', {})
  assert.match(w.service.find(a, 'goal').description, /Not available/)
  failMessage = 'registry temporarily closed'
  w.emit('commands/change', {})
  assert.equal(w.rt.warnings.length, 6, 'failure after a successful registration warns again')

  // Unmounting and remounting clears dedupe state for that session.
  w.emit('agent/disposed', { agent: a })
  w.emit('agent/created', { agent: a })
  assert.equal(w.rt.warnings.length, 7, 'failure after unmount and remount warns again')
})

test('real DSH CommandRuntime contract: agent-scoped command keeps its handler with zero rt.warn while globals are shadowed', async (t) => {
  const ctx = new Context()
  await ctx.plugin(CommandRuntime)
  t.after(async () => { await ctx.fiber.dispose() })

  const warnings = []
  const rt = {
    ctx,
    config: {},
    chatOwners: new Map([['bot-session', 'bot-1']]),
    warn: (...args) => warnings.push(args.join(' ')),
  }
  install(rt)

  let globalRuns = 0
  let feedbackRuns = 0
  let computerUseRuns = 0
  let commandsService
  await ctx.plugin({
    inject: ['commands'],
    apply(inner) {
      commandsService = inner.commands
      inner.commands.register({
        name: 'feedback',
        description: 'Global feedback command',
        handler: () => { feedbackRuns += 1; return { kind: 'success', text: 'global feedback ran' } },
      })
      inner.commands.register({
        name: 'plan',
        description: 'Global plan command',
        handler: () => { globalRuns += 1; return { kind: 'success', text: 'global plan ran' } },
      })
    },
  })

  const makeAgent = (sessionId) => {
    const events = []
    const agent = {
      session: { id: sessionId, append: (type, data) => events.push({ type, data }) },
      ctx: undefined,
    }
    const scope = createScope(ctx, agent)
    t.after(async () => { await scope.dispose() })
    agent.ctx = scope.ctx
    return { agent, events }
  }

  const { agent: botAgent } = makeAgent('bot-session')
  const { agent: plainAgent } = makeAgent('plain-session')

  // Register an agent-scoped /computer-use command in botAgent's exact scope, just like DSH does.
  await botAgent.ctx.plugin({
    name: 'test-computer-use',
    inject: ['commands'],
    apply(child) {
      child.commands.register({
        name: 'computer-use',
        description: 'Agent-scoped computer-use command',
        handler: () => { computerUseRuns += 1; return { kind: 'success', text: 'computer-use active' } },
      })
    },
  })

  // Confirm DSH's real contract: descriptors have no scope field, and same-scope re-registration
  // throws `command "<name>" is already registered in this scope`.
  const beforeDescriptors = commandsService.list(botAgent)
  const cuDescriptor = beforeDescriptors.find(d => d.name === 'computer-use')
  assert.ok(cuDescriptor)
  assert.equal('scope' in cuDescriptor, false)
  assert.throws(
    () => botAgent.ctx.get('commands').register({
      name: 'computer-use',
      description: 'duplicate',
      handler: () => ({ kind: 'success' }),
    }),
    /^Error: command "computer-use" is already registered in this scope$/,
  )

  // Mount the command shield via agent/created and wait for serial listeners.
  await ctx.serial('agent/created', { agent: botAgent })
  await ctx.serial('agent/created', { agent: plainAgent })

  // Trigger multiple commands/change events by adding and removing another global command.
  let liftCompact
  await ctx.plugin({
    inject: ['commands'],
    apply(inner) {
      liftCompact = inner.commands.register({
        name: 'compact',
        description: 'Global compact command',
        handler: () => { globalRuns += 1; return { kind: 'success', text: 'global compact ran' } },
      })
    },
  })
  liftCompact()
  await ctx.plugin({
    inject: ['commands'],
    apply(inner) {
      inner.commands.register({
        name: 'compact',
        description: 'Global compact command',
        handler: () => { globalRuns += 1; return { kind: 'success', text: 'global compact ran' } },
      })
    },
  })

  assert.deepEqual(warnings, [], 'no rt.warn should be emitted for real DSH same-scope command collisions')

  const signal = new AbortController().signal
  const botFeedback = await commandsService.execute(botAgent, '/feedback report', [], signal)
  assert.equal(botFeedback.result.kind, 'success', 'safe /feedback command passes through in Bot chat')
  assert.equal(botFeedback.result.text, 'global feedback ran')
  assert.equal(feedbackRuns, 1)

  const botPlan = await commandsService.execute(botAgent, '/plan now', [], signal)
  assert.equal(botPlan.result.kind, 'error')
  assert.match(botPlan.result.text, /DSH \/plan command does not run in a Bot's chat/)
  assert.equal(globalRuns, 0)

  const botCompact = await commandsService.execute(botAgent, '/compact', [], signal)
  assert.equal(botCompact.result.kind, 'error')
  assert.match(botCompact.result.text, /DSH \/compact command does not run in a Bot's chat/)

  const botComputerUse = await commandsService.execute(botAgent, '/computer-use', [], signal)
  assert.equal(botComputerUse.result.kind, 'success')
  assert.equal(botComputerUse.result.text, 'computer-use active')
  assert.equal(computerUseRuns, 1)

  const plainPlan = await commandsService.execute(plainAgent, '/plan now', [], signal)
  assert.equal(plainPlan.result.kind, 'success')
  assert.equal(plainPlan.result.text, 'global plan ran')
  assert.equal(globalRuns, 1)
})
