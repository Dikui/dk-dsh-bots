import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createRuntime } from '../index.js'
import {
  POLICY_BUCKETS,
  POLICY_PROFILES,
  DSH_IM_TOOLS,
  HARD_CONFLICT_TOOLS,
  classifyToolBucket,
  describeBot,
  evaluateCommand,
  evaluatePromptSection,
  evaluateTool,
  normalizeDshAccess,
} from '../src/host/bot-access-policy.js'
import { install as installAgentCommands } from '../src/host/agent-commands.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { install as installAccessPolicy } from '../src/host/bot-access-policy.js'
import { install as installStore } from '../src/host/store.js'
import { fakeContext } from './fake-ctx.js'

const HARD_CONFLICT_SAMPLE = [
  'subagent',
  'subagent_fork',
  'workflow',
  'ralph',
  'spawn_teammate',
  'session_search',
  'dsh-cua',
  'ask_user_question',
  'create_goal',
  'update_goal',
  'get_goal',
  ...DSH_IM_TOOLS,
]

function makeFixtureRuntime() {
  const bots = {
    std: {
      id: 'std',
      sessionId: 'std-chat',
      name: 'Std',
      model: 'custom/chat',
      codeMode: 'hybrid',
      dshAccess: {
        mode: 'inherit',
        skills: true,
        deny: ['mcp__blocked_*'],
        allow: ['web_search', 'mcp__extra_*'],
      },
    },
    stdRestrict: {
      id: 'stdRestrict',
      sessionId: 'std-restrict-chat',
      name: 'StdRestrict',
      model: 'custom/chat',
      dshAccess: {
        mode: 'restrict',
        skills: false,
        deny: ['bash'],
        allow: ['im_send', 'subagent', 'session_search', 'dsh-cua', 'web_search', 'mcp__off_*'],
      },
    },
    priv: {
      id: 'priv',
      sessionId: 'priv-chat',
      name: 'Priv',
      private: true,
      model: 'custom/chat',
      dshAccess: { mode: 'inherit', skills: true, deny: [], allow: [] },
    },
    loc: {
      id: 'loc',
      sessionId: 'loc-chat',
      name: 'Loc',
      model: 'local-claude-code/sonnet',
    },
    ext: {
      id: 'ext',
      sessionId: 'ext-chat',
      name: 'Ext',
      external: true,
      model: 'custom/chat',
    },
  }
  const rooms = {
    r1: {
      id: 'r1',
      sessionId: 'r1-relay',
      members: ['std', 'priv'],
      sessions: { std: 'r1-std', priv: 'r1-priv' },
    },
  }
  const chatOwners = new Map([
    ['std-chat', 'std'],
    ['std-restrict-chat', 'stdRestrict'],
    ['priv-chat', 'priv'],
    ['loc-chat', 'loc'],
    ['ext-chat', 'ext'],
    ['std-task', 'std'],
  ])
  const taskOwners = new Map([
    ['std-task', { botId: 'std', taskId: 't1' }],
  ])
  const groupOwners = new Map([
    ['r1-std', { botId: 'std', roomId: 'r1' }],
    ['r1-priv', { botId: 'priv', roomId: 'r1' }],
  ])
  const roomOwners = new Map([['r1-relay', 'r1']])

  const rt = {
    state: { bots, rooms, mainBotIds: ['std'] },
    chatOwners,
    taskOwners,
    groupOwners,
    roomOwners,
    pastOwners: new Map(),
    botOf: id => bots[id],
    roomOf: id => (id === 'r1' || id === 'r1-relay' ? rooms.r1 : undefined),
    sessionOfRoom: room => room.sessionId,
    isMain: id => id === 'std',
    chatOf: id => bots[id]?.sessionId,
    teamTools: [
      { name: 'ask_user' },
      { name: 'delegate_work' },
      { name: 'skill' },
      { name: 'group_schedule_create' },
      { name: 'group_relay' },
      { name: 'prepare_ds_bot_issue' },
    ],
    localAgentTools: [{ name: 'approve_agent_action' }],
    codeModeFor: id => (id === 'std-chat' ? 'hybrid' : 'off'),
    computerStatus: () => ({ state: 'ready' }),
    hasBotComputerTool: (id, name) => id === 'std-chat' && name === 'computer_handoff',
    hasBotCapabilityTool: (id, name) => id === 'std-chat' && name === 'cap_custom',
    connectorOffFor: botId => (botId === 'stdRestrict' ? ['mcp__off_'] : []),
    pluginDeniedRules: botId => (botId === 'stdRestrict'
      ? { prefixes: ['plug_off_'], exact: ['plug_bad'], scopedDenied: new Set(), protectedTools: new Set() }
      : { prefixes: [], exact: [], scopedDenied: new Set(), protectedTools: new Set() }),
    isPluginToolBlockedForBot: (botId, name) => botId === 'stdRestrict' && (name === 'plug_bad' || name.startsWith('plug_off_')),
    contextRuntime: { isLocal: id => id === 'loc-chat' },
    isBridgedPluginPromptSection: section => section === 'bridged-plugin-doc',
  }
  return rt
}

test('BotAccessPolicy exports expected buckets, profiles, IM conflict set, and normalizes dshAccess', () => {
  assert.deepEqual(POLICY_BUCKETS, ['conflict', 'workspace', 'bot-owned', 'dsh-restricted', 'dsh-optional'])
  assert.deepEqual(POLICY_PROFILES, ['relay', 'task', 'private', 'standard'])
  assert.equal(DSH_IM_TOOLS.length, 8)
  for (const name of HARD_CONFLICT_SAMPLE) {
    assert.equal(HARD_CONFLICT_TOOLS.has(name), true, `${name} must be in HARD_CONFLICT_TOOLS`)
  }
  assert.deepEqual(normalizeDshAccess(undefined), { mode: 'inherit', skills: true, deny: [], allow: [] })
  assert.deepEqual(normalizeDshAccess({
    mode: 'bogus',
    skills: false,
    deny: [' mcp__a* ', '', 123, 'mcp__a*', 'bash'],
    allow: [' web_search ', null, 'web_search'],
  }), {
    mode: 'inherit',
    skills: false,
    deny: ['mcp__a*', 'bash'],
    allow: ['web_search'],
  })
  // 'bogus' normalizes to 'inherit'; valid 'restrict' stays 'restrict'.
  assert.equal(normalizeDshAccess({ mode: 'bogus' }).mode, 'inherit')
  assert.equal(normalizeDshAccess({ mode: 'restrict' }).mode, 'restrict')
})

test('evaluateTool enforces 5 buckets across all 4 profiles, hard blacklist, Phase 2 defaults, and Phase 3b inherit preview', () => {
  const rt = makeFixtureRuntime()
  const heldStd = { isolated: true, added: new Set(['ask_user', 'delegate_work', 'skill']) }
  const heldRestrict = { isolated: true, added: new Set(['ask_user', 'delegate_work', 'skill', 'im_send']) }
  const heldTask = { isolated: true, added: new Set(['ask_user', 'delegate_work']) }
  const heldPriv = { isolated: true, added: new Set(['ask_user', 'delegate_work']) }
  const heldRelay = { isolated: true, relay: true, added: new Set(['group_relay']) }

  // 1. Hard-conflict blacklist NEVER passes, even with dshAccess.allow, held.added, or inheritStandardDshTools.
  for (const [sid, held] of [
    ['std-chat', heldStd],
    ['std-restrict-chat', heldRestrict],
    ['priv-chat', heldPriv],
    ['std-task', heldTask],
    ['r1-relay', heldRelay],
    ['loc-chat', heldStd],
    ['ext-chat', heldStd],
  ]) {
    for (const conflict of [...HARD_CONFLICT_SAMPLE, 'cua', 'cua_driver_native__click']) {
      const d1 = evaluateTool(rt, sid, conflict, { held, requireScoped: true })
      const d2 = evaluateTool(rt, sid, conflict, { held, requireScoped: true, inheritStandardDshTools: true })
      assert.equal(d1.allow, false, `${sid} must block conflict ${conflict}`)
      assert.equal(d2.allow, false, `${sid} must still block conflict ${conflict} when inheritStandardDshTools=true`)
      assert.equal(classifyToolBucket(rt, sid, conflict, { held }), 'conflict')
    }
  }

  // Occupied computerStatus also conflicts even for computer_handoff / cap cua if isComputerTool.
  assert.equal(evaluateTool(rt, 'std-chat', 'computer_handoff', { held: heldStd, requireScoped: true }).allow, true)
  const occupiedRt = { ...rt, computerStatus: () => ({ state: 'occupied' }) }
  assert.equal(evaluateTool(occupiedRt, 'std-chat', 'cua', { held: heldStd, requireScoped: true }).allow, false)

  // 2. Relay profile allows ONLY group_relay.
  assert.equal(evaluateTool(rt, 'r1-relay', 'group_relay', { held: heldRelay, requireScoped: true }).allow, true)
  assert.equal(evaluateTool(rt, 'r1-relay', 'read', { held: heldRelay, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'r1-relay', 'ask_user', { held: heldRelay, requireScoped: true }).allow, false)

  // 3. Task profile blocks task-forbidden tools while keeping workspace & allowed bot-owned tools.
  assert.equal(evaluateTool(rt, 'std-task', 'read', { held: heldTask, requireScoped: true }).allow, true)
  assert.equal(evaluateTool(rt, 'std-task', 'browser_handoff', { held: heldTask, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-task', 'schedule_create', { held: heldTask, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-task', 'plugin_manager', { held: heldTask, requireScoped: true }).allow, false)

  // 4. Phase 2 default denies unapproved dsh-optional tools; explicit dshAccess.allow + capability/codeMode pass;
  //    offFor + pluginDenied + dshAccess.deny + skills:false cannot be bypassed by dshAccess.allow.
  assert.equal(evaluateTool(rt, 'std-chat', 'read', { held: heldStd, requireScoped: true }).allow, true)
  assert.equal(evaluateTool(rt, 'std-chat', 'other_dsh_tool', { held: heldStd, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-chat', 'web_search', { held: heldStd, requireScoped: true }).allow, true)
  assert.equal(evaluateTool(rt, 'std-chat', 'mcp__extra_query', { held: heldStd, requireScoped: true }).allow, true)
  assert.equal(evaluateTool(rt, 'std-chat', 'mcp__blocked_del', { held: heldStd, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-chat', 'run_code', { held: heldStd, requireScoped: true }).allow, true)
  assert.equal(evaluateTool(rt, 'std-chat', 'cap_custom', { held: heldStd, requireScoped: true }).allow, true)

  assert.equal(evaluateTool(rt, 'std-restrict-chat', 'bash', { held: heldRestrict, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-restrict-chat', 'skill', { held: heldRestrict, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-restrict-chat', 'mcp__off_ping', { held: heldRestrict, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-restrict-chat', 'plug_bad', { held: heldRestrict, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-restrict-chat', 'plug_off_op', { held: heldRestrict, requireScoped: true }).allow, false)

  // 5. Phase 3b inherit simulation admits dsh-optional ONLY on standard + mode:'inherit'.
  assert.equal(evaluateTool(rt, 'std-chat', 'other_dsh_tool', { held: heldStd, requireScoped: true, inheritStandardDshTools: true }).allow, true)
  assert.equal(evaluateTool(rt, 'std-restrict-chat', 'other_dsh_tool', { held: heldRestrict, requireScoped: true, inheritStandardDshTools: true }).allow, false)
  assert.equal(evaluateTool(rt, 'priv-chat', 'other_dsh_tool', { held: heldPriv, requireScoped: true, inheritStandardDshTools: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-task', 'other_dsh_tool', { held: heldTask, requireScoped: true, inheritStandardDshTools: true }).allow, false)
  assert.equal(evaluateTool(rt, 'r1-relay', 'other_dsh_tool', { held: heldRelay, requireScoped: true, inheritStandardDshTools: true }).allow, false)

  // Non-Bot session passes untouched.
  assert.equal(evaluateTool(rt, 'user-main', 'im_send').allow, true)
})

test('describeBot, evaluatePromptSection, and evaluateCommand report accurate policy state and Phase 2 / Phase 3b readiness', () => {
  const rt = makeFixtureRuntime()

  assert.deepEqual(describeBot(rt, 'std'), {
    botId: 'std',
    botType: 'standard',
    profile: 'standard',
    isPrivate: false,
    isMain: true,
    dshAccess: { mode: 'inherit', skills: true, deny: ['mcp__blocked_*'], allow: ['web_search', 'mcp__extra_*'] },
    connectorOff: [],
    pluginDenied: { prefixes: [], exact: [], scopedDenied: [] },
    codeMode: 'hybrid',
    computerLevel: 'off',
    inheritStandardDshTools: false,
  })
  assert.deepEqual(describeBot(rt, 'priv').profile, 'private')
  assert.equal(describeBot(rt, 'loc').botType, 'local')
  assert.equal(describeBot(rt, 'ext').botType, 'external')
  assert.equal(describeBot(rt, 'stdRestrict').connectorOff[0], 'mcp__off_')
  assert.deepEqual(describeBot(rt, 'stdRestrict').pluginDenied.exact, ['plug_bad'])
  assert.equal(describeBot(rt, 'missing'), undefined)

  // Prompt sections.
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'tool:im_send'), false)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'tool:subagent'), false)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'team:policy'), false)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'tool:goal'), false)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'tool:read'), true)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'bot-skills'), true)
  assert.equal(evaluatePromptSection(rt, 'std-restrict-chat', 'bot-skills'), false)
  assert.equal(evaluatePromptSection(rt, 'std-restrict-chat', 'tool:skill'), false)
  assert.equal(evaluatePromptSection(rt, 'loc-chat', 'bot-identity'), true)
  assert.equal(evaluatePromptSection(rt, 'loc-chat', 'tool:delegate_work'), true)
  assert.equal(evaluatePromptSection(rt, 'loc-chat', 'bridged-plugin-doc', { hasBridgedTool: () => true }), true)
  assert.equal(evaluatePromptSection(rt, 'loc-chat', 'tool:read'), false)
  assert.equal(evaluatePromptSection(rt, 'loc-chat', 'unrelated-dsh-section'), false)
  assert.equal(evaluatePromptSection(rt, 'user-main', 'team:policy'), true)

  // Commands: Phase 2 default blocks all commands in Bot chats & relay chats, none outside.
  assert.equal(evaluateCommand(rt, 'std-chat', '/compact').allow, false)
  assert.match(evaluateCommand(rt, 'std-chat', '/goal').reason, /a Bot's chat/)
  assert.equal(evaluateCommand(rt, 'r1-relay', '/goal').allow, false)
  assert.match(evaluateCommand(rt, 'r1-relay', '/goal').reason, /group Goal/)
  assert.equal(evaluateCommand(rt, 'r1-std', '/compact').allow, true)
  assert.equal(evaluateCommand(rt, 'user-main', '/goal').allow, true)

  // Phase 3b conflictOnly simulation: allows benign commands in Bot chat, blocks conflicts & relay.
  assert.equal(evaluateCommand(rt, 'std-chat', '/compact', { conflictOnly: true }).allow, true)
  for (const cmd of ['/goal', '/subagent', '/workflow', '/ralph', '/spawn_teammate', '/teammate', '/agents', '/im']) {
    assert.equal(evaluateCommand(rt, 'std-chat', cmd, { conflictOnly: true }).allow, false, `${cmd} must remain blocked in conflictOnly`)
  }
  assert.equal(evaluateCommand(rt, 'r1-relay', '/compact', { conflictOnly: true }).allow, false)
})

test('store adopt() normalizes bot.dshAccess, drops corrupt shapes, and leaves untouched Bots without dshAccess clean', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-dsh-access-store-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const initial = {
    version: 1,
    mainBotIds: ['clean'],
    revision: 1,
    bots: {
      clean: { id: 'clean', sessionId: 'clean-s', name: 'Clean', createdAt: 1 },
      dirty: {
        id: 'dirty',
        sessionId: 'dirty-s',
        name: 'Dirty',
        createdAt: 2,
        dshAccess: { mode: 'restrict', skills: false, deny: [' mcp__x ', '', 'mcp__x'], allow: [42, ' web_search '], extra: true },
      },
      corrupt: {
        id: 'corrupt',
        sessionId: 'corrupt-s',
        name: 'Corrupt',
        createdAt: 3,
        dshAccess: ['not', 'an', 'object'],
      },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(initial))

  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = {
    config: {},
    home,
    statePath: join(home, 'state.json'),
    ctx,
    warn: () => {},
    botOf: undefined,
  }
  installStore(rt)
  installAccessPolicy(rt)
  await rt.load()

  assert.equal('dshAccess' in rt.state.bots.clean, false, 'Bots without dshAccess must not gain an extra field')
  assert.deepEqual(rt.state.bots.dirty.dshAccess, {
    mode: 'restrict',
    skills: false,
    deny: ['mcp__x'],
    allow: ['web_search'],
  })
  assert.equal('dshAccess' in rt.state.bots.corrupt, false, 'corrupt array dshAccess must be removed')

  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal('dshAccess' in saved.bots.clean, false)
  assert.deepEqual(saved.bots.dirty.dshAccess, {
    mode: 'restrict',
    skills: false,
    deny: ['mcp__x'],
    allow: ['web_search'],
  })
})

test('real DSH ToolsService + full runtime wires all 6 enforcement seams + agent-commands end-to-end', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-policy-e2e-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const team = {
    version: 1,
    mainBotIds: ['std'],
    revision: 1,
    bots: {
      std: {
        id: 'std',
        sessionId: 'std-s',
        name: 'Standard',
        model: 'custom/chat',
        codeMode: 'hybrid',
        dshAccess: {
          mode: 'inherit',
          skills: false,
          deny: ['delegate_work', 'mcp__blocked_*'],
          allow: ['mcp__allowed_tool'],
        },
        createdAt: 1,
      },
      loc: {
        id: 'loc',
        sessionId: 'loc-s',
        name: 'Local',
        model: 'local-claude-code/sonnet',
        dshAccess: { mode: 'inherit', skills: true, deny: ['ask_user'], allow: [] },
        createdAt: 2,
      },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Group',
        sessionId: 'r1-relay',
        members: ['std'],
        sessions: { std: 'r1-std' },
        createdAt: 3,
      },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))

  const hostCtx = fakeContext()
  t.after(() => hostCtx.dispose())

  const root = new Context()
  t.after(() => root.fiber.dispose())
  await mountAgentLoopTestDependencies(root)

  const makeTool = name => ({
    name,
    description: `Tool ${name}`,
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: async () => `ran:${name}`,
  })

  // Register global DSH tools on real ToolsService: workspace, foreign optional, allow-matched, deny-matched, conflicts, and all 8 IM tools.
  for (const name of [
    'read',
    'foreign_dsh_tool',
    'mcp__allowed_tool',
    'mcp__blocked_tool',
    'subagent',
    'workflow',
    'ralph',
    'spawn_teammate',
    'session_search',
    'dsh-cua',
    'cua',
    ...DSH_IM_TOOLS,
  ]) {
    root.tools.register(makeTool(name))
  }

  const capturedStreamTools = []
  class PolicyTestAdapter extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      capturedStreamTools.push((options.tools ?? []).map(t => t.name))
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['policy-test'], new PolicyTestAdapter())
  await mountAgentLoopTestHarness(root)
  hostCtx.tools = root.tools
  hostCtx.llm = root.llm
  hostCtx.plugin = root.plugin.bind(root)

  let capturedCodeModeOpts = null
  const fakeCodeMode = {
    plugin: {
      apply: (_ctx, _cfg, opts) => {
        capturedCodeModeOpts = opts
        return { dispose() {}, run: async () => ({}) }
      },
    },
    config: { mode: 'hybrid' },
  }

  const rt = createRuntime(hostCtx, { home, github: false, diagnosticsFile: false }, fakeCodeMode)
  await rt.load()

  // Bridge real DSH root events -> runtime policy hooks.
  for (const fn of hostCtx.listeners.get('system-prompt/assemble') ?? []) {
    root.on('system-prompt/assemble', fn)
  }
  const baseLlm = root.llm
  hostCtx.llm = {
    ...baseLlm,
    stream: (options) => {
      const chain = hostCtx.listeners.get('llm/stream') ?? []
      return chain.reduceRight((next, fn) => () => fn(options, next), () => baseLlm.stream(options))()
    },
  }

  const stdAgent = await root.agentLoop.create(SessionId('std-s'), { provider: 'policy-test', model: 'test' })
  const relayAgent = await root.agentLoop.create(SessionId('r1-relay'), { provider: 'policy-test', model: 'test' })

  // Register agent-scoped disallowed tools directly on agent.ctx.tools (bypassing tools.restrict).
  stdAgent.ctx.tools.register(makeTool('agent_direct_secret'))
  stdAgent.ctx.tools.register(makeTool('cua_driver_native__click'))
  stdAgent.ctx.tools.register(makeTool('im_send'))

  for (const fn of hostCtx.listeners.get('agent/created') ?? []) {
    await fn({ agent: stdAgent })
    await fn({ agent: relayAgent })
  }

  // Seam 1: tools.restrict + agent.ctx.tools.guard execute through real DSH ToolsService.
  const runTool = async (agent, name) => {
    const batch = await agent.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: 'c1', name, arguments: '{}' }],
      agent,
      signal: new AbortController().signal,
    })
    return batch.results[0].result
  }

  const readRes = await runTool(stdAgent, 'read')
  assert.equal(readRes.isError, false)
  assert.match(JSON.stringify(readRes.content), /ran:read/)
  const allowedRes = await runTool(stdAgent, 'mcp__allowed_tool')
  assert.equal(allowedRes.isError, false)
  assert.match(JSON.stringify(allowedRes.content), /ran:mcp__allowed_tool/)

  // All 8 IM tools, hard conflicts, unapproved global foreign_dsh_tool, and direct agent-scoped leaks are denied!
  for (const blocked of [
    ...DSH_IM_TOOLS,
    'subagent',
    'workflow',
    'ralph',
    'spawn_teammate',
    'session_search',
    'dsh-cua',
    'cua',
    'foreign_dsh_tool',
    'mcp__blocked_tool',
    'delegate_work',
    'skill',
  ]) {
    const res = await runTool(stdAgent, blocked)
    assert.equal(res.isError, true, `std-s execution of ${blocked} must fail/be denied`)
  }
  // Specifically prove agent-scoped tools (invisible to tools.restrict) are blocked by agent.ctx.tools.guard reason!
  const directSecretRes = await runTool(stdAgent, 'agent_direct_secret')
  assert.equal(directSecretRes.isError, true)
  assert.match(JSON.stringify(directSecretRes.content), /not available in this Bot session/)
  const directCuaRes = await runTool(stdAgent, 'cua_driver_native__click')
  assert.equal(directCuaRes.isError, true)
  assert.match(JSON.stringify(directCuaRes.content), /computer-use policy conflict/)
  // Even though stdAgent also registered im_send directly on agent.ctx.tools, guard denies it with IM conflict!
  const directImRes = await runTool(stdAgent, 'im_send')
  assert.equal(directImRes.isError, true)
  assert.match(JSON.stringify(directImRes.content), /DSH native IM tools conflict/)

  // Relay agent blocks read & im_send.
  assert.equal((await runTool(relayAgent, 'read')).isError, true)
  assert.equal((await runTool(relayAgent, 'im_send')).isError, true)

  // Seam 2: tools/pre-execute explicitly blocks hard conflicts and disallowed tools on scoped Bot session,
  // and blocks hard conflicts even on unscoped Bot sessions.
  const runPreExecute = (exec) => (hostCtx.listeners.get('tools/pre-execute') ?? [])
    .reduceRight((next, fn) => () => fn(exec, next), async () => ({ kind: 'allow' }))()
  const imPreRes = await runPreExecute({ name: 'im_send', arguments: {}, agent: stdAgent })
  assert.equal(imPreRes.kind, 'deny')
  const foreignPreRes = await runPreExecute({ name: 'foreign_dsh_tool', arguments: {}, agent: stdAgent })
  assert.equal(foreignPreRes.kind, 'deny')
  // Even without agent/created scoping, hard conflicts (subagent, im_*) are denied at tools/pre-execute!
  const unscopedSubagent = await runPreExecute({ name: 'subagent', arguments: {}, agent: { id: 'r1-std', session: { id: 'r1-std' } } })
  assert.equal(unscopedSubagent.kind, 'deny')

  // Seam 3: system-prompt/assemble filters disallowed tools & sections, runs stabilize(), and forgets on disposal.
  const assembled = await root.serial('system-prompt/assemble', {}, { agent: stdAgent }, async () => ({
    tools: [
      { name: 'read' },
      { name: 'mcp__allowed_tool' },
      { name: 'im_send' },
      { name: 'subagent' },
      { name: 'foreign_dsh_tool' },
      { name: 'skill' },
      { name: 'delegate_work' },
    ],
    sections: [
      { name: 'bot-identity', content: 'id' },
      { name: 'bot-skills', content: 'skills' },
      { name: 'tool:read', content: 'read' },
      { name: 'tool:im_send', content: 'im' },
      { name: 'tool:subagent', content: 'sub' },
      { name: 'team:policy', content: 'policy' },
    ],
  }))
  assert.deepEqual(assembled.tools.map(t => t.name), ['read', 'mcp__allowed_tool'])
  assert.deepEqual(assembled.sections.map(s => s.name), ['bot-identity', 'tool:read'])

  // Pinner stabilizes section set across calls for the same session/epoch and releases on forget.
  const assembled2 = await root.serial('system-prompt/assemble', {}, { agent: stdAgent }, async () => ({
    tools: [{ name: 'read' }],
    sections: [{ name: 'bot-identity', content: 'id' }],
  }))
  assert.ok(assembled2.sections.some(s => s.name === 'bot-identity'))

  // Seam 4: llm/stream filters injected options.tools through BotAccessPolicy.
  const adapterStream = {
    sessionId: 'std-s',
    provider: 'policy-test',
    model: 'test',
    messages: [],
    tools: [
      { name: 'read' },
      { name: 'mcp__allowed_tool' },
      ...DSH_IM_TOOLS.map(name => ({ name })),
      { name: 'subagent' },
      { name: 'dsh-cua' },
      { name: 'foreign_dsh_tool' },
      { name: 'delegate_work' },
    ],
  }
  const streamAgentIter = rt.ctx.llm.stream(adapterStream)
  assert.ok(streamAgentIter)
  for await (const _chunk of streamAgentIter) void _chunk
  assert.deepEqual(capturedStreamTools[0], ['read', 'mcp__allowed_tool'])

  // Seam 5: bot-code-mode filterTools filters out disallowed / conflict / deny tools.
  rt.scopeCodeMode(stdAgent)
  assert.ok(capturedCodeModeOpts && typeof capturedCodeModeOpts.filterTools === 'function')
  const cmFiltered = capturedCodeModeOpts.filterTools([
    { name: 'read' },
    { name: 'ask_user' },
    { name: 'im_send' },
    { name: 'subagent' },
    { name: 'session_search' },
    { name: 'delegate_work' },
    { name: 'mcp__blocked_x' },
    { name: 'mcp__allowed_tool' },
    { name: 'foreign_dsh_tool' },
  ])
  assert.deepEqual(cmFiltered.map(t => t.name), ['read', 'ask_user', 'mcp__allowed_tool'])

  // Disposal cleanup lifts guard & forgets pinner cache cleanly.
  for (const fn of hostCtx.listeners.get('agent/disposed') ?? []) {
    await fn({ agent: stdAgent })
  }

  // Seam 6: local-agents toolsFor filters through BotAccessPolicy.
  const locCtx = fakeContext()
  t.after(() => locCtx.dispose())
  const locRt = {
    config: {},
    home,
    ctx: locCtx,
    botModelServices: { llm: locCtx.llm },
    state: {
      ...rt.state,
      localAgents: { custom: [{ id: 'x', name: 'X', command: process.execPath, args: [] }], sessions: {} },
    },
    teamTools: [{ name: 'ask_user' }, { name: 'delegate_work' }, { name: 'im_send' }],
    isBotSession: id => id === 'loc-s',
    selfOf: () => 'loc',
    botOf: id => rt.state.bots[id],
    botAccessPolicy: rt.botAccessPolicy,
    save: async () => {},
    warn: () => {},
  }
  installLocalAgents(locRt)
  const adapter = locCtx.adapters?.[0]?.adapter
  assert.ok(adapter && typeof adapter.deps?.toolsFor === 'function')
  const bridged = adapter.deps.toolsFor({
    tools: [
      { name: 'ask_user' },
      { name: 'delegate_work' },
      { name: 'im_send' },
      { name: 'subagent' },
      { name: 'approve_agent_action' },
    ],
  }, 'loc-s')
  assert.deepEqual(bridged.map(t => t.name), ['delegate_work', 'approve_agent_action'])

  // Seam 7: agent-commands wires through evaluateCommand.
  const registeredCmds = []
  const commandsSvc = {
    list: () => [
      { name: 'compact', description: 'Compact' },
      { name: 'goal', description: 'Goal' },
    ],
    register: (def) => {
      registeredCmds.push(def)
      return () => {}
    },
  }
  const cmdCtx = fakeContext()
  t.after(() => cmdCtx.dispose())
  installAgentCommands({
    config: {},
    ctx: cmdCtx,
    state: rt.state,
    chatOwners: rt.chatOwners,
    roomOf: rt.roomOf,
    sessionOfRoom: rt.sessionOfRoom,
    chatOf: rt.chatOf,
    resolveSession: rt.resolveSession,
    botAccessPolicy: rt.botAccessPolicy,
  })
  const cmdCreated = cmdCtx.listeners.get('agent/created')?.[0]
  await cmdCreated?.({
    agent: {
      session: { id: 'std-s' },
      ctx: {
        plugin: (pluginObj) => {
          pluginObj.apply({ get: key => (key === 'commands' ? commandsSvc : undefined) })
          return { dispose: () => {} }
        },
        effect: () => {},
      },
    },
  })
  assert.deepEqual(registeredCmds.map(c => c.name), ['compact', 'goal'])
  assert.match(registeredCmds[0].handler().text, /The DSH \/compact command does not run in a Bot's chat/)
})
