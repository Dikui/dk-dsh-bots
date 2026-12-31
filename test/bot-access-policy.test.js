import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createTestAgent, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createRuntime } from '../index.js'
import {
  DEFAULT_NEW_BOT_DSH_TOOLS,
  POLICY_BUCKETS,
  POLICY_PROFILES,
  DSH_IM_TOOLS,
  HARD_CONFLICT_TOOLS,
  MAIN_GOVERNANCE_TOOLS,
  NORMAL_GOVERNANCE_TOOLS,
  PERSISTENT_TERMINAL_TOOLS,
  classifyToolBucket,
  describeBot,
  evaluateCommand,
  evaluatePromptSection,
  evaluateTool,
  hasBotOwnSkills,
  normalizeDshAccess,
} from '../src/host/bot-access-policy.js'
import { install as installAccessPolicy } from '../src/host/bot-access-policy.js'
import { install as installStore } from '../src/host/store.js'
import { buildTeamCapabilities } from '../src/host/team-capabilities.js'
import { validateConfigProposalDshAccess } from '../src/host/tools.js'
import { mountBotConnector } from '../src/host/bot-mcp.js'
import { fakeContext } from './fake-ctx.js'

const HARD_CONFLICT_SAMPLE = [
  'subagent',
  'subagent_fork',
  'workflow',
  'ralph',
  'spawn_teammate',
  'session_search',
  'session_event_search',
  'session_trace',
  'session_event_trace',
  'session_event_read',
  'ask_user_question',
  'exit_plan_mode',
  'create_goal',
  'update_goal',
  'get_goal',
  ...DSH_IM_TOOLS,
  ...PERSISTENT_TERMINAL_TOOLS,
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
    ['std-restrict-task', 'stdRestrict'],
  ])
  const taskOwners = new Map([
    ['std-task', { botId: 'std', taskId: 't1' }],
    ['std-restrict-task', { botId: 'stdRestrict', taskId: 't2' }],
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
  assert.deepEqual(POLICY_PROFILES, ['relay', 'task', 'standard'])
  assert.equal(DSH_IM_TOOLS.length, 8)
  for (const name of HARD_CONFLICT_SAMPLE) {
    assert.equal(HARD_CONFLICT_TOOLS.has(name), true, `${name} must be in HARD_CONFLICT_TOOLS`)
  }
  const sessionFixture = makeFixtureRuntime()
  for (const toolName of ['session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read']) {
    const decision = evaluateTool(sessionFixture, 'std-chat', toolName)
    assert.equal(decision.allow, false, `${toolName} must be refused in Bot sessions`)
    assert.match(decision.reason, /read_own_chat/, `${toolName} refusal should redirect to read_own_chat`)
  }
  for (const toolName of ['session_event_read', 'session_event_search', 'session_event_trace']) {
    assert.equal(DEFAULT_NEW_BOT_DSH_TOOLS.includes(toolName), false, `${toolName} must not remain in DEFAULT_NEW_BOT_DSH_TOOLS`)
  }
  assert.deepEqual(normalizeDshAccess(undefined), { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] })
  assert.deepEqual(normalizeDshAccess({
    mode: 'bogus',
    skills: false,
    deny: [' mcp__a* ', '', 123, 'mcp__a*', 'bash', '*'],
    allow: [' web_search ', null, 'web_search'],
  }), {
    mode: 'restrict',
    skills: true,
    deny: ['bash', '*'],
    allow: [],
    selected: [],
  })
  // Canonical normalization always returns mode: 'restrict', skills: true, allow: [], and exact tool names or '*'.
  assert.equal(normalizeDshAccess({ mode: 'bogus' }).mode, 'restrict')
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
    for (const conflict of HARD_CONFLICT_SAMPLE) {
      const d1 = evaluateTool(rt, sid, conflict, { held, requireScoped: true })
      const d2 = evaluateTool(rt, sid, conflict, { held, requireScoped: true, inheritStandardDshTools: true })
      assert.equal(d1.allow, false, `${sid} must block conflict ${conflict}`)
      assert.equal(d2.allow, false, `${sid} must still block conflict ${conflict} when inheritStandardDshTools=true`)
      assert.equal(classifyToolBucket(rt, sid, conflict, { held }), 'conflict')
    }
  }
  const terminalRefusal = evaluateTool(rt, 'std-chat', 'terminal_open', { held: heldStd, requireScoped: true })
  assert.equal(terminalRefusal.allow, false)
  assert.match(terminalRefusal.reason, /persistent terminals/i)
  assert.match(terminalRefusal.reason, /bash or pwsh/i)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'tool:terminal_open'), false)

  // Under v0.0.78 every optional DSH tool (including cua*, plugin_manager, workspace, and third-party plugins)
  // requires an explicit grant; legacy inherit/allow never grants access.
  for (const cuaTool of ['cua', 'cua_run_code', 'dsh-cua']) {
    assert.equal(classifyToolBucket(rt, 'std-chat', cuaTool, { held: heldStd }), 'dsh-optional')
    assert.equal(evaluateTool(rt, 'std-chat', cuaTool, { held: heldStd, requireScoped: true }).allow, false)
    assert.equal(evaluateTool(rt, 'std-task', cuaTool, { held: heldTask, requireScoped: true }).allow, false)
    assert.equal(evaluateTool(rt, 'r1-relay', cuaTool, { held: heldRelay, requireScoped: true }).allow, false)
    assert.equal(evaluateTool(rt, 'priv-chat', cuaTool, { held: heldPriv, requireScoped: true }).allow, false)
  }
  assert.equal(evaluateTool(rt, 'std-restrict-chat', 'dsh-cua', { held: heldRestrict, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-restrict-chat', 'cua', { held: heldRestrict, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-chat', 'cua_driver_native__click', { held: heldStd, requireScoped: true }).allow, false)

  // 2. Relay profile allows ONLY group_relay.
  assert.equal(evaluateTool(rt, 'r1-relay', 'group_relay', { held: heldRelay, requireScoped: true }).allow, true)
  assert.equal(evaluateTool(rt, 'r1-relay', 'read', { held: heldRelay, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'r1-relay', 'ask_user', { held: heldRelay, requireScoped: true }).allow, false)

  // 3. Task profile blocks task-forbidden tools and keeps unselected workspace/optional tools denied.
  assert.equal(evaluateTool(rt, 'std-task', 'read', { held: heldTask, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-task', 'cua_run_code', { held: heldTask, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-task', 'schedule_create', { held: heldTask, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-task', 'schedule_edit', { held: heldTask, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-task', 'group_schedule_create', { held: heldTask, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-task', 'schedule_script', { held: heldTask, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-task', 'plugin_manager', { held: heldTask, requireScoped: true }).allow, false)

  // plugin_manager requires explicit grant on all profiles and stays denied when denied, task, or relay.
  assert.equal(classifyToolBucket(rt, 'std-chat', 'plugin_manager', { held: heldStd }), 'dsh-optional')
  assert.equal(evaluateTool(rt, 'std-chat', 'plugin_manager', { held: heldStd, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-restrict-chat', 'plugin_manager', { held: heldRestrict, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'r1-relay', 'plugin_manager', { held: heldRelay, requireScoped: true }).allow, false)
  rt.state.bots.std.dshAccess.deny = ['mcp__blocked_*', 'plugin_manager']
  assert.equal(evaluateTool(rt, 'std-chat', 'plugin_manager', { held: heldStd, requireScoped: true }).allow, false)
  rt.state.bots.std.dshAccess.deny = ['mcp__blocked_*']

  // 4. Without explicit selected grants, optional/workspace tools stay denied; PTC root and owned tools remain available.
  assert.equal(evaluateTool(rt, 'std-chat', 'read', { held: heldStd, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-chat', 'other_dsh_tool', { held: heldStd, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-chat', 'web_search', { held: heldStd, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-chat', 'mcp__extra_query', { held: heldStd, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-chat', 'mcp__blocked_del', { held: heldStd, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-chat', 'run_code', { held: heldStd, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-chat', 'cap_custom', { held: heldStd, requireScoped: true }).allow, true)

  assert.equal(evaluateTool(rt, 'std-restrict-chat', 'bash', { held: heldRestrict, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-restrict-chat', 'skill', { held: heldRestrict, requireScoped: true }).allow, false)

  // 5. Explicit allowlist matrix: unselected optional tools stay denied across all profiles.
  assert.equal(evaluateTool(rt, 'std-chat', 'other_dsh_tool', { held: heldStd, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-chat', 'other_dsh_tool', { held: heldStd, requireScoped: true, inheritStandardDshTools: false }).allow, false)
  assert.equal(evaluateTool(rt, 'std-restrict-chat', 'other_dsh_tool', { held: heldRestrict, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'priv-chat', 'other_dsh_tool', { held: heldPriv, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'ext-chat', 'other_dsh_tool', { held: heldStd, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-task', 'other_dsh_tool', { held: heldTask, requireScoped: true }).allow, false)
  // Chief gets non-disabled host skills by default; non-Chief ordinary Bots require explicit selection.
  assert.equal(evaluateTool(rt, 'std-task', 'skill', { held: heldTask, requireScoped: true }).allow, true)
  assert.equal(evaluateTool(rt, 'std-restrict-task', 'other_dsh_tool', { held: heldTask, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'std-restrict-task', 'skill', { held: heldTask, requireScoped: true }).allow, false)
  assert.equal(evaluateTool(rt, 'r1-relay', 'other_dsh_tool', { held: heldRelay, requireScoped: true }).allow, false)

  // Non-Bot session passes untouched.
  assert.equal(evaluateTool(rt, 'user-main', 'im_send').allow, true)
})

test('describeBot, evaluatePromptSection, and evaluateCommand report accurate policy state and Phase 2 / Phase 3b readiness', () => {
  const rt = makeFixtureRuntime()

  const stdDesc = describeBot(rt, 'std')
  assert.deepEqual({ ...stdDesc, equipment: undefined }, {
    botId: 'std',
    botType: 'standard',
    profile: 'standard',
    isMain: true,
    dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] },
    dshAccessRevision: 0,
    pendingLegacyIds: [],
    globalToolIds: [],
    connectorOff: [],
    pluginDenied: { prefixes: [], exact: [], scopedDenied: [] },
    computerLevel: 'off',
    inheritStandardDshTools: false,
    equipment: undefined,
  })
  assert.deepEqual(stdDesc.equipment.governanceTools, [...MAIN_GOVERNANCE_TOOLS])
  assert.deepEqual(stdDesc.equipment.hardConflictTools, [...HARD_CONFLICT_TOOLS].sort())
  assert.equal(stdDesc.equipment.dshSkillsInherited, true)
  assert.ok(stdDesc.equipment.skills.some(s => s.id === 'prove-it-works' && s.source === 'builtin' && s.mode === 'off' && s.effective === false))
  assert.deepEqual(describeBot(rt, 'priv').equipment.governanceTools, [...NORMAL_GOVERNANCE_TOOLS])
  assert.deepEqual(describeBot(rt, 'priv').profile, 'standard')
  assert.equal(describeBot(rt, 'loc').botType, 'standard')
  assert.equal(describeBot(rt, 'ext').botType, 'standard')
  assert.deepEqual(describeBot(rt, 'stdRestrict').connectorOff, [])
  assert.deepEqual(describeBot(rt, 'stdRestrict').pluginDenied.exact, [])
  assert.equal(describeBot(rt, 'missing'), undefined)

  // Prompt sections under allowlist isolation.
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'tool:im_send'), false)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'tool:subagent'), false)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'team:policy'), false)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'tool:goal'), false)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'tool:read'), false)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'tool:plugin_manager'), false)
  assert.equal(evaluatePromptSection(rt, 'std-task', 'tool:plugin_manager'), false)
  assert.equal(evaluatePromptSection(rt, 'std-task', 'skill-catalog'), false)
  assert.equal(evaluatePromptSection(rt, 'std-restrict-task', 'skill-catalog'), false)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'bot-skills'), false)
  assert.equal(evaluatePromptSection(rt, 'std-restrict-chat', 'bot-skills'), false)
  assert.equal(evaluatePromptSection(rt, 'std-restrict-chat', 'tool:skill'), false)
  assert.equal(evaluatePromptSection(rt, 'loc-chat', 'bot-identity'), true)
  assert.equal(evaluatePromptSection(rt, 'loc-chat', 'tool:delegate_work'), true)
  assert.equal(evaluatePromptSection(rt, 'loc-chat', 'tool:read'), false)
  assert.equal(evaluatePromptSection(rt, 'loc-chat', 'unrelated-dsh-section'), true)
  assert.equal(evaluatePromptSection(rt, 'user-main', 'team:policy'), true)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'plan:policy'), false)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'plan:status'), false)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'tool:exit_plan_mode'), false)
  assert.equal(evaluatePromptSection(rt, 'user-main', 'plan:policy'), true)
  assert.match(evaluateTool(rt, 'std-chat', 'exit_plan_mode').reason, /plan mode/i)

  // Commands: Phase 3b conflict-only default blocks conflict commands in Bot chats & all commands in relay,
  // while passing safe DSH / third-party plugin commands through.
  assert.equal(evaluateCommand(rt, 'std-chat', '/compact').allow, false)
  assert.equal(evaluateCommand(rt, 'std-chat', '/plan').allow, false)
  assert.equal(evaluateCommand(rt, 'std-chat', '/feedback').allow, true)
  assert.equal(evaluateCommand(rt, 'std-chat', '/custom-plugin:run').allow, true)
  assert.match(evaluateCommand(rt, 'std-chat', '/goal').reason, /a Bot's chat/)
  assert.equal(evaluateCommand(rt, 'r1-relay', '/goal').allow, false)
  assert.match(evaluateCommand(rt, 'r1-relay', '/goal').reason, /group Goal/)
  assert.equal(evaluateCommand(rt, 'r1-std', '/compact').allow, true)
  assert.equal(evaluateCommand(rt, 'user-main', '/goal').allow, true)

  for (const cmd of ['/goal', '/compact', '/plan', '/subagent', '/subagent_fork', '/workflow', '/ralph', '/spawn_teammate', '/session_search', '/teammate', '/agents', '/im', '/目标', '/压缩']) {
    assert.equal(evaluateCommand(rt, 'std-chat', cmd).allow, false, `${cmd} must remain blocked in Bot chat`)
  }
  assert.equal(evaluateCommand(rt, 'r1-relay', '/plan').allow, false)
  assert.equal(evaluateCommand(rt, 'r1-relay', '/feedback').allow, false)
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
        dshAccess: { mode: 'restrict', skills: false, deny: [' mcp__x ', '', 'mcp__x', 'web_*'], allow: [42, ' web_search '], extra: true },
      },
      edge: {
        id: 'edge',
        sessionId: 'edge-s',
        name: 'Edge',
        createdAt: 4,
        dshAccess: { mode: 'restrict', skills: false, deny: ['*'], allow: [], selected: [] },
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
    skills: true,
    deny: ['web_search', 'web_fetch'],
    allow: [],
    selected: [],
  })
  assert.deepEqual(rt.state.bots.edge.dshAccess, {
    mode: 'restrict',
    skills: true,
    deny: ['*'],
    allow: [],
    selected: [],
  })
  assert.equal('dshAccess' in rt.state.bots.corrupt, false, 'corrupt array dshAccess must be removed')

  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal('dshAccess' in saved.bots.clean, false)
  assert.deepEqual(saved.bots.dirty.dshAccess, {
    mode: 'restrict',
    skills: true,
    deny: ['web_search', 'web_fetch'],
    allow: [],
    selected: [],
  })
  assert.deepEqual(saved.bots.edge.dshAccess, {
    mode: 'restrict',
    skills: true,
    deny: ['*'],
    allow: [],
    selected: [],
  })
})

test('real DSH ToolsService + full runtime wires all 6 enforcement seams + agent-commands end-to-end', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-policy-e2e-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const team = {
    version: 1,
    mainBotIds: ['chief'],
    revision: 1,
    bots: {
      chief: {
        id: 'chief',
        sessionId: 'chief-s',
        name: 'Chief',
        model: 'custom/chat',
        createdAt: 0,
      },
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
          allow: ['mcp__allowed__tool'],
        },
        tasks: [
          { id: 't1', sessionId: 'std-task', status: 'running', segments: [], startedAt: 1, updatedAt: 1 },
        ],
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
    'plugin_manager',
    'mcp__allowed__tool',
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
  hostCtx.plugin = function (plugin, config) {
    if (this && this !== hostCtx && this.tools && this.tools !== hostCtx.tools) {
      let dispose
      const ready = Promise.resolve().then(() => (typeof plugin?.apply === 'function' ? plugin.apply(this, config) : undefined)).then((res) => {
        dispose = typeof res === 'function' ? res : res?.dispose
      })
      return {
        await: () => ready,
        dispose: async () => {
          await ready.catch(() => {})
          await dispose?.()
        },
      }
    }
    return root.plugin(plugin, config)
  }

  const rt = createRuntime(hostCtx, { home, github: false, diagnosticsFile: false })
  await rt.load()
  // Under v0.0.78 every optional/workspace/MCP tool requires explicit verified grants.
  const { grantIdentity: gid } = await import('../src/host/grant-records.js')
  const seamTools = ['read', 'mcp__allowed__tool', 'foreign_dsh_tool', 'dsh-cua', 'cua', 'plugin_manager']
  const seamSelected = seamTools.map(name => (name === 'mcp__allowed__tool' ? 'dsh:mcp:allowed:mcp__allowed__tool' : `dsh:tool:${name}`))
  rt.toolSources = name => (seamTools.includes(name) ? [{ pluginId: 'test-seam', version: '1.0.0', tool: name }] : undefined)
  rt.state.bots.std.dshAccess = {
    mode: 'restrict',
    skills: true,
    deny: ['mcp__blocked_*'],
    allow: [],
    selected: seamSelected,
  }
  rt.state.bots.std.grantRecords = rt.state.bots.std.dshAccess.selected.map(id => ({ id, kind: 'tool', identity: gid(rt, id) }))
  rt.state.bots.std.pendingLegacyIds = []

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

  const stdAgent = await createTestAgent(root, SessionId('std-s'), { provider: 'policy-test', model: 'test' })
  const taskAgent = await createTestAgent(root, SessionId('std-task'), { provider: 'policy-test', model: 'test' })
  const relayAgent = await createTestAgent(root, SessionId('r1-relay'), { provider: 'policy-test', model: 'test' })

  // Register agent-scoped disallowed tools directly on agent.ctx.tools (bypassing tools.restrict).
  stdAgent.ctx.tools.register(makeTool('agent_direct_secret'))
  stdAgent.ctx.tools.register(makeTool('mcp__blocked_on_demand'))
  stdAgent.ctx.tools.register(makeTool('cua_driver_native__click'))
  stdAgent.ctx.tools.register(makeTool('im_send'))

  for (const fn of hostCtx.listeners.get('agent/created') ?? []) {
    await fn({ agent: stdAgent })
    await fn({ agent: taskAgent })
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
  const allowedRes = await runTool(stdAgent, 'mcp__allowed__tool')
  assert.equal(allowedRes.isError, false)
  assert.match(JSON.stringify(allowedRes.content), /ran:mcp__allowed__tool/)
  const inheritedRes = await runTool(stdAgent, 'foreign_dsh_tool')
  assert.equal(inheritedRes.isError, false, 'std-s inherits non-conflicting optional DSH tool')
  assert.match(JSON.stringify(inheritedRes.content), /ran:foreign_dsh_tool/)

  // All 8 IM tools, hard conflicts, dshAccess-denied tools, and direct agent-scoped leaks are denied!
  for (const blocked of [
    ...DSH_IM_TOOLS,
    'subagent',
    'workflow',
    'ralph',
    'spawn_teammate',
    'session_search',
    'mcp__blocked_tool',
    'delegate_work',
    'skill',
  ]) {
    const res = await runTool(stdAgent, blocked)
    assert.equal(res.isError, true, `std-s execution of ${blocked} must fail/be denied`)
  }
  // Standard Bot receives explicitly granted tools (read, mcp__allowed__tool, foreign_dsh_tool, dsh-cua, cua, plugin_manager).
  for (const allowedOpt of ['dsh-cua', 'cua', 'plugin_manager']) {
    const res = await runTool(stdAgent, allowedOpt)
    assert.equal(res.isError, false, `std-s inherits optional ${allowedOpt}`)
  }
  // Background task follows owning Bot inherit for foreign_dsh_tool, while still blocking plugin_manager & cua.
  assert.equal((await runTool(taskAgent, 'foreign_dsh_tool')).isError, false, 'std-task inherits optional foreign_dsh_tool')
  assert.equal((await runTool(taskAgent, 'plugin_manager')).isError, true, 'std-task blocks plugin_manager')
  assert.equal((await runTool(taskAgent, 'cua')).isError, true, 'std-task blocks cua')
  // Specifically prove agent-scoped tools (invisible to tools.restrict) are blocked by agent.ctx.tools.guard:
  // dshAccess.deny matches block on-demand registrations even on standard Bots, and restrict mode blocks agent_direct_secret too.
  const directBlockedMcp = await runTool(stdAgent, 'mcp__blocked_on_demand')
  assert.equal(directBlockedMcp.isError, true)
  assert.match(JSON.stringify(directBlockedMcp.content), /not available in this Bot session/)
  const directOptionalStd = await runTool(stdAgent, 'agent_direct_secret')
  assert.equal(directOptionalStd.isError, true, 'unselected agent-scoped optional tool is denied under v0.0.78')
  rt.state.bots.std.dshAccess = { mode: 'restrict', skills: false, deny: ['delegate_work', 'mcp__blocked_*'], allow: ['mcp__allowed__tool'] }
  rt.reapplyToolMasks()
  const directSecretRes = await runTool(stdAgent, 'agent_direct_secret')
  assert.equal(directSecretRes.isError, true)
  assert.match(JSON.stringify(directSecretRes.content), /not available in this Bot session/)
  rt.state.bots.std.dshAccess = { mode: 'inherit', skills: false, deny: ['delegate_work', 'mcp__blocked_*'], allow: ['mcp__allowed__tool'] }
  rt.reapplyToolMasks()
  const directCuaRes = await runTool(stdAgent, 'cua_driver_native__click')
  assert.equal(directCuaRes.isError, true, 'unselected native CUA driver tool is denied under v0.0.78')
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
  assert.equal(foreignPreRes.kind, 'deny', 'stdAgent denies unselected optional tool at tools/pre-execute after dshAccess reset')
  // Even without agent/created scoping, hard conflicts (subagent, im_*) are denied at tools/pre-execute!
  const unscopedSubagent = await runPreExecute({ name: 'subagent', arguments: {}, agent: { id: 'r1-std', session: { id: 'r1-std' } } })
  assert.equal(unscopedSubagent.kind, 'deny')

  // Restore std's verified explicit selection (keeping skills: false and deny) for Seam 3 & Seam 4.
  rt.state.bots.std.dshAccess = {
    mode: 'restrict',
    skills: false,
    deny: ['delegate_work', 'mcp__blocked_*'],
    allow: [],
    selected: seamSelected,
  }
  rt.reapplyToolMasks()

  // Seam 3: system-prompt/assemble filters disallowed tools & sections, runs stabilize(), and forgets on disposal.
  const assembled = await root.serial('system-prompt/assemble', {}, { agent: stdAgent }, async () => ({
    tools: [
      { name: 'read' },
      { name: 'mcp__allowed__tool' },
      { name: 'im_send' },
      { name: 'subagent' },
      { name: 'plugin_manager' },
      { name: 'foreign_dsh_tool' },
      { name: 'skill' },
      { name: 'delegate_work' },
    ],
    sections: [
      { name: 'bot-identity', content: 'id' },
      { name: 'bot-skills', content: 'skills' },
      { name: 'tool:read', content: 'read' },
      { name: 'tool:plugin_manager', content: 'pm' },
      { name: 'tool:im_send', content: 'im' },
      { name: 'tool:subagent', content: 'sub' },
      { name: 'team:policy', content: 'policy' },
    ],
  }))
  assert.deepEqual(assembled.tools.map(t => t.name), ['read', 'mcp__allowed__tool', 'plugin_manager', 'foreign_dsh_tool'])
  assert.deepEqual(assembled.sections.map(s => s.name), ['bot-identity', 'tool:read', 'tool:plugin_manager'])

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
      { name: 'mcp__allowed__tool' },
      ...DSH_IM_TOOLS.map(name => ({ name })),
      { name: 'subagent' },
      { name: 'plugin_manager' },
      { name: 'dsh-cua' },
      { name: 'foreign_dsh_tool' },
      { name: 'delegate_work' },
    ],
  }
  const streamAgentIter = rt.ctx.llm.stream(adapterStream)
  assert.ok(streamAgentIter)
  for await (const _chunk of streamAgentIter) void _chunk
  assert.deepEqual(capturedStreamTools[0], ['read', 'mcp__allowed__tool', 'plugin_manager', 'dsh-cua', 'foreign_dsh_tool'])

})

test('Phase 3b profiles inherit safe DSH MCP & plugin tools on standard only, enforce hard blacklist, and support pattern forms', () => {
  const rt = makeFixtureRuntime()
  const heldStd = { isolated: true, added: new Set(['ask_user', 'delegate_work']) }
  const heldRestrict = { isolated: true, added: new Set(['ask_user', 'delegate_work']) }
  const heldPriv = { isolated: true, added: new Set(['ask_user', 'delegate_work']) }
  const heldTask = { isolated: true, added: new Set(['ask_user', 'delegate_work']) }

  // Under v0.0.78 every optional/workspace/MCP/plugin tool requires an explicit grant.
  for (const safeTool of ['ArtifactCreate', 'ArtifactRead', 'mcp__github__list_issues', 'mcp__github__load_tools']) {
    assert.equal(evaluateTool(rt, 'std-chat', safeTool, { held: heldStd, requireScoped: true }).allow, false, `std-chat blocks unselected ${safeTool}`)
    assert.equal(evaluateTool(rt, 'priv-chat', safeTool, { held: heldPriv, requireScoped: true }).allow, false, `priv-chat blocks unselected ${safeTool}`)
    assert.equal(evaluateTool(rt, 'ext-chat', safeTool, { held: heldStd, requireScoped: true }).allow, false, `ext-chat blocks unselected ${safeTool}`)
    assert.equal(evaluateTool(rt, 'std-task', safeTool, { held: heldTask, requireScoped: true }).allow, false, `std-task blocks unselected ${safeTool}`)
    assert.equal(evaluateTool(rt, 'std-restrict-task', safeTool, { held: heldTask, requireScoped: true }).allow, false, `std-restrict-task blocks ${safeTool}`)
    assert.equal(evaluateTool(rt, 'std-restrict-chat', safeTool, { held: heldRestrict, requireScoped: true }).allow, false, `restrict blocks ${safeTool}`)
  }

  // Hard conflicts (including subagent*, all 8 im_*, and unowned job_*) never pass on any profile.
  for (const conflict of [...DSH_IM_TOOLS, 'subagent', 'subagent_codex', 'subagent_custom', 'workflow', 'ralph', 'spawn_teammate', 'session_search', 'ask_user_question', 'job_list', 'job_kill', 'job_output']) {
    assert.equal(evaluateTool(rt, 'std-chat', conflict, { held: heldStd, requireScoped: true }).allow, false, `std-chat blocks conflict ${conflict}`)
    assert.equal(evaluateTool(rt, 'ext-chat', conflict, { held: heldStd, requireScoped: true }).allow, false, `ext-chat blocks conflict ${conflict}`)
  }
  // cua_run_code / dsh-cua require explicit grant on all profiles.
  for (const cuaTool of ['cua_run_code', 'dsh-cua']) {
    assert.equal(evaluateTool(rt, 'std-chat', cuaTool, { held: heldStd, requireScoped: true }).allow, false, `std-chat blocks unselected ${cuaTool}`)
    assert.equal(evaluateTool(rt, 'ext-chat', cuaTool, { held: heldStd, requireScoped: true }).allow, false, `ext-chat blocks unselected ${cuaTool}`)
    assert.equal(evaluateTool(rt, 'std-task', cuaTool, { held: heldTask, requireScoped: true }).allow, false, `std-task blocks ${cuaTool}`)
  }
  // Bot-owned job_list (in rt.teamTools) remains allowed!
  const prevTeamTools = rt.teamTools
  rt.teamTools = [...(prevTeamTools ?? []), { name: 'job_list' }]
  assert.equal(evaluateTool(rt, 'std-chat', 'job_list', { held: { isolated: true, added: new Set(['job_list']) }, requireScoped: true }).allow, true)
  rt.teamTools = prevTeamTools

  // Pattern forms in dshAccess.deny: mcp:<s>, mcp__<s>__, mcp__<s>__*, prefix*, exact, connector:<s>.
  rt.state.bots.std.dshAccess = {
    mode: 'inherit',
    deny: ['mcp:notion', 'mcp__sqlite__', 'Artifact*', 'exact_ban'],
    allow: [],
  }
  for (const banned of ['mcp__notion__load_tools', 'mcp__notion__search', 'mcp__sqlite__load_tools', 'mcp__sqlite__query', 'ArtifactCreate', 'exact_ban']) {
    assert.equal(evaluateTool(rt, 'std-chat', banned, { held: heldStd, requireScoped: true }).allow, false, `${banned} denied`)
  }
  assert.equal(evaluateTool(rt, 'std-chat', 'mcp__github__search', { held: heldStd, requireScoped: true }).allow, false)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'mcp:notion'), false)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'mcp:notion:tools'), false)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'mcp:sqlite'), false)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'mcp:sqlite:tools'), false)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'mcp:github'), false)
  assert.equal(evaluatePromptSection(rt, 'std-chat', 'mcp:github:tools'), false)
  assert.equal(evaluatePromptSection(rt, 'priv-chat', 'mcp:github'), false)
  assert.equal(evaluatePromptSection(rt, 'ext-chat', 'mcp:github'), false)
  assert.equal(evaluatePromptSection(rt, 'std-task', 'mcp:github'), false)
  assert.equal(evaluatePromptSection(rt, 'std-restrict-task', 'mcp:github'), false)
})

test('Phase 5 describe-bot RPC exposes sanitized pluginInventory, native DSH MCP servers, and read-only parity while rejecting pruned dead routes', async (t) => {
  const { INLINE_CHANNEL_ROUTES } = await import('../src/host/channel.js')
  assert.equal(INLINE_CHANNEL_ROUTES.includes('stop-subagent'), false)

  const home = mkdtempSync(join(tmpdir(), 'dsb-phase5-describe-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['std'],
    revision: 1,
    capabilities: {
      version: 1,
      items: {
        'custom-guide': { name: 'custom-guide', kind: 'skill', description: 'Custom guide', content: 'Follow steps.', createdBy: 'std', createdAt: 1, updatedAt: 1 },
        'pending-stdio': { name: 'pending-stdio', kind: 'mcp', description: 'Pending stdio', transport: 'stdio', command: 'node', args: [], env: {}, approved: false, createdBy: 'std', createdAt: 1, updatedAt: 1 },
        'remote-http': { name: 'remote-http', kind: 'mcp', description: 'HTTP MCP', transport: 'streamable-http', url: 'https://example.test/mcp', headers: {}, approved: true, createdBy: 'std', createdAt: 1, updatedAt: 1 },
      },
    },
    bots: {
      std: { id: 'std', sessionId: 'std-s', name: 'Standard', capabilities: ['custom-guide', 'pending-stdio'], packs: ['verified-work'], createdAt: 1 },
      worker: { id: 'worker', sessionId: 'worker-s', name: 'Worker', createdAt: 2 },
    },
  }))

  const root = new Context()
  t.after(() => root.fiber.dispose())
  await mountAgentLoopTestDependencies(root)
  root.tools.register({ name: 'mcp__notion__native_search', description: 'notion', parameters: { type: 'object', properties: {} }, output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] }, execute: async () => 'ok' })

  const hostCtx = fakeContext({
    services: {
      ocr: { readDocument: async () => '' },
      pluginInventory: {
        list: async () => ({
          entries: [
            {
              entryId: 'dk-dsh-ocr',
              moduleName: '@deepseek-ai/dk-dsh-ocr',
              label: 'Document Reader (OCR)',
              enabled: true,
              status: 'active',
              path: '/secret/local/path/ocr',
              configPath: '/Users/dev/.dsh/ocr.json',
            },
            {
              entryId: 'disabled-plugin',
              moduleName: 'disabled-plugin',
              enabled: false,
            },
          ],
        }),
      },
      skills: {
        list: async () => [{ name: 'office', description: 'DSH office skill', source: 'bundled' }],
      },
      tools: root.tools,
    },
  })
  hostCtx.plugin = function (plugin, config) {
    if (this && this !== hostCtx && this.tools && this.tools !== hostCtx.tools) {
      let dispose
      const ready = Promise.resolve().then(() => (typeof plugin?.apply === 'function' ? plugin.apply(this, config) : undefined)).then((res) => {
        dispose = typeof res === 'function' ? res : res?.dispose
      })
      return {
        await: () => ready,
        dispose: async () => { await ready.catch(() => {}); await dispose?.() },
      }
    }
    return root.plugin(plugin, config)
  }
  t.after(() => hostCtx.dispose())

  let apiRoute
  const origRegister = hostCtx.connection.fetch.register
  hostCtx.connection.fetch.register = (route) => {
    if (route.path === '/api/bot') apiRoute = route
    return origRegister(route)
  }

  const rt = createRuntime(hostCtx, { home, github: false, diagnosticsFile: false })
  await rt.load()

  // Register a Bots-own `bot-mcp.js` connector named `botonly` so `listDshMcpServers` excludes it
  // while retaining native DSH MCP server `notion`.
  const connFiber = mountBotConnector(rt, {
    inject: ['tools'],
    apply(c) { c.tools.register({ name: 'mcp__botonly__custom', description: 'bot', inputSchema: { type: 'object', properties: {} }, execute: async () => '' }) },
  }, { serverName: 'botonly' })
  await connFiber.await()
  t.after(() => connFiber.dispose())

  const callRpc = async (endpoint, payload = {}) => {
    const res = await apiRoute.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload }),
    }))
    return res.json()
  }

  assert.equal(
    rt.channelRoutes().some(entry => entry.endpoint === 'describe-bot' && entry.domain === 'bot-access' && entry.readOnly === true),
    true,
  )

  const invalidRes = await callRpc('describe-bot', { botId: '' })
  assert.equal(invalidRes.ok, false)
  assert.equal(invalidRes.error.code, 'bot/invalid')

  const missingRes = await callRpc('describe-bot', { botId: 'missing' })
  assert.equal(missingRes.ok, false)
  assert.equal(missingRes.error.code, 'bot/not-found')

  const desc = await callRpc('describe-bot', { botId: 'std' })
  assert.equal(desc.ok, true)
  assert.equal(desc.value.botId, 'std')
  assert.deepEqual(desc.value.dshAccess, { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] })
  assert.deepEqual(desc.value.dshMcpServers, ['notion'])
  assert.equal(desc.value.pluginInventory.available, true)
  assert.deepEqual(desc.value.pluginInventory.optionalPlugins, {})
  assert.equal(desc.value.pluginInventory.entries.length, 2)
  assert.equal(Object.hasOwn(desc.value.pluginInventory.entries[0], 'path'), false)
  assert.equal(Object.hasOwn(desc.value.pluginInventory.entries[0], 'configPath'), false)
  assert.equal(desc.value.pluginInventory.entries[0].label, 'Document Reader (OCR)')
  assert.equal(desc.value.pluginInventory.entries[1].enabled, false)

  // Equipment summary for Main Bot.
  assert.deepEqual(desc.value.equipment.governanceTools, [...MAIN_GOVERNANCE_TOOLS])
  assert.deepEqual(desc.value.equipment.hardConflictTools, [...HARD_CONFLICT_TOOLS].sort())
  assert.equal(desc.value.equipment.dshSkillsInherited, true)
  const officeSkill = desc.value.equipment.skills.find(s => s.name === 'office')
  assert.deepEqual(officeSkill, { id: 'office', name: 'office', source: 'dsh', mode: 'always', effective: true })
  const customSkill = desc.value.equipment.skills.find(s => s.name === 'custom-guide')
  assert.deepEqual(customSkill, { id: 'custom-guide', name: 'custom-guide', source: 'custom', mode: 'always', effective: true })
  const builtinSkill = desc.value.equipment.skills.find(s => s.name === 'test-first')
  assert.deepEqual(builtinSkill, { id: 'test-first', name: 'test-first', source: 'builtin', mode: 'always', effective: true })
  assert.deepEqual(desc.value.equipment.tools.find(tool => tool.id === 'mcp:notion'), {
    id: 'mcp:notion', name: 'notion', kind: 'mcp', source: 'dsh', enabled: true,
  })
  assert.deepEqual(desc.value.equipment.tools.find(tool => tool.id === 'plugin:dk-dsh-ocr'), {
    id: 'plugin:dk-dsh-ocr', name: 'Document Reader (OCR)', kind: 'plugin', source: 'dsh', enabled: true,
  })
  assert.deepEqual(desc.value.equipment.tools.find(tool => tool.id === 'plugin:disabled-plugin'), {
    id: 'plugin:disabled-plugin', name: 'disabled-plugin', kind: 'plugin', source: 'dsh', enabled: false,
  })
  assert.deepEqual(desc.value.equipment.tools.find(tool => tool.id === 'pending-stdio'), {
    id: 'pending-stdio', name: 'pending-stdio', kind: 'mcp', source: 'custom', enabled: true, approved: false, transport: 'stdio',
  })
  assert.deepEqual(desc.value.equipment.tools.find(tool => tool.id === 'remote-http'), {
    id: 'remote-http', name: 'remote-http', kind: 'mcp', source: 'custom', enabled: false, approved: true, transport: 'streamable-http',
  })

  // Normal Bot governance list.
  const workerDesc = await callRpc('describe-bot', { botId: 'worker' })
  assert.equal(workerDesc.ok, true)
  assert.deepEqual(workerDesc.value.equipment.governanceTools, [...NORMAL_GOVERNANCE_TOOLS])

  // Bot-facing list_capabilities returns the same sanitized DSH host metadata as describe-bot.
  const listCapabilities = rt.teamTools.find(d => d.name === 'list_capabilities')
  assert.ok(listCapabilities)
  const listedBefore = await listCapabilities.execute({}, { agent: { id: 'std-s' } })
  assert.match(listedBefore, /DSH host:/)
  assert.match(listedBefore, /Access policy: mode=restrict, global skills=on; selected=\(none\)/)
  assert.match(listedBefore, /Document Reader \(OCR\) \(dk-dsh-ocr\) — enabled \(active\)/)
  assert.match(listedBefore, /disabled-plugin — disabled/)
  assert.doesNotMatch(listedBefore, /\/secret\/local\/path\/ocr/)
  assert.doesNotMatch(listedBefore, /configPath/)
  assert.match(listedBefore, /- notion — enabled \[dsh:mcp:notion\]/)
  assert.match(listedBefore, /- office — active \[dsh:skill:office\]/)

  // Even when no shared capabilities are saved, list_capabilities still returns DSH metadata.
  const origLibraryView = rt.capabilityLibraryView
  rt.capabilityLibraryView = () => []
  let listedEmptyShared
  try {
    listedEmptyShared = await listCapabilities.execute({}, { agent: { id: 'worker-s' } })
  } finally {
    rt.capabilityLibraryView = origLibraryView
  }
  assert.match(listedEmptyShared, /No shared capabilities are saved yet\./)
  assert.match(listedEmptyShared, /DSH host:/)
  assert.match(listedEmptyShared, /Document Reader \(OCR\) \(dk-dsh-ocr\) — enabled \(active\)/)

  const updated = await callRpc('update-bot', {
    id: 'std',
    dshAccess: { mode: 'restrict', skills: false, deny: ['web_search'], allow: ['mcp:notion'] },
  })
  assert.equal(updated.ok, true)
  const descAfter = await callRpc('describe-bot', { botId: 'std' })
  assert.deepEqual(descAfter.value.dshAccess, {
    mode: 'restrict',
    skills: true,
    deny: ['web_search'],
    allow: [],
    selected: [],
  })
  assert.equal(descAfter.value.equipment.dshSkillsInherited, true)
  assert.equal(descAfter.value.equipment.skills.find(s => s.name === 'office').effective, true)
  assert.equal(descAfter.value.equipment.skills.find(s => s.name === 'custom-guide').effective, true)
  assert.equal(descAfter.value.equipment.skills.find(s => s.name === 'test-first').effective, true)
  assert.equal(descAfter.value.equipment.tools.find(tool => tool.id === 'mcp:notion').enabled, true)

  const listedAfter = await listCapabilities.execute({}, { agent: { id: 'std-s' } })
  assert.match(listedAfter, /Access policy: mode=restrict, global skills=on; deny=web_search; selected=\(none\)/)
  assert.match(listedAfter, /- notion — enabled \[dsh:mcp:notion\]/)
  assert.match(listedAfter, /- office — active \[dsh:skill:office\]/)

  // Read-only computer mode allows describe-bot while refusing update-bot.
  rt.readOnly = () => 'Locked elsewhere'
  const roDescribe = await callRpc('describe-bot', { botId: 'std' })
  assert.equal(roDescribe.ok, true)
  const roUpdate = await callRpc('update-bot', { id: 'std', dshAccess: { mode: 'inherit' } })
  assert.equal(roUpdate.ok, false)
})

test('dshAccess.skills=false blocks DSH global skill inheritance while preserving Bot-owned skills', () => {
  const rt = makeFixtureRuntime()
  rt.state.capabilities = {
    items: {
      'own-skill': { name: 'own-skill', kind: 'skill', description: 'Own', content: 'Mine' },
      'own-mcp': { name: 'own-mcp', kind: 'mcp', transport: 'streamable-http', url: 'https://example.test/mcp' },
    },
  }
  rt.state.bots.noOwn = { id: 'noOwn', sessionId: 'no-own-s', name: 'NoOwn', capabilities: ['own-mcp'], dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] } }
  rt.state.bots.withCustom = { id: 'withCustom', sessionId: 'with-custom-s', name: 'WithCustom', capabilities: ['own-skill'], dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] } }
  rt.state.bots.withPack = { id: 'withPack', sessionId: 'with-pack-s', name: 'WithPack', capabilities: ['test-first'], dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] } }
  rt.state.bots.withDeny = { id: 'withDeny', sessionId: 'with-deny-s', name: 'WithDeny', capabilities: ['own-skill'], dshAccess: { mode: 'restrict', skills: true, deny: ['skill'], allow: [], selected: [] } }
  rt.chatOwners.set('no-own-s', 'noOwn')
  rt.chatOwners.set('with-custom-s', 'withCustom')
  rt.chatOwners.set('with-pack-s', 'withPack')
  rt.chatOwners.set('with-deny-s', 'withDeny')

  // MCP-only Bot has no own skills.
  assert.equal(hasBotOwnSkills(rt, 'no-own-s'), false)
  assert.equal(evaluateTool(rt, 'no-own-s', 'skill').allow, false)
  assert.equal(evaluatePromptSection(rt, 'no-own-s', 'bot-skills'), false)
  assert.equal(evaluatePromptSection(rt, 'no-own-s', 'tool:skill'), false)
  assert.equal(evaluatePromptSection(rt, 'no-own-s', 'skills'), false)
  assert.equal(evaluatePromptSection(rt, 'no-own-s', 'skill-catalog'), false)

  // Bot with custom skill or built-in catalog pack keeps Bot-owned `skill`, skips global inheritance.
  for (const sid of ['with-custom-s', 'with-pack-s']) {
    assert.equal(hasBotOwnSkills(rt, sid), true)
    assert.deepEqual(evaluateTool(rt, sid, 'skill'), { allow: true, reason: undefined, bucket: 'bot-owned' })
    assert.equal(evaluateTool(rt, sid, 'skill', { skipAllowlistCheck: true }).allow, true)
    assert.equal(evaluateTool(rt, sid, 'skill', { held: { isolated: true, added: new Set(['skill']) }, requireScoped: true }).allow, true)
    assert.equal(evaluateTool(rt, sid, 'skill', { held: { isolated: true, added: new Set() }, requireScoped: true }).allow, true)
    assert.equal(evaluatePromptSection(rt, sid, 'bot-skills'), true)
    assert.equal(evaluatePromptSection(rt, sid, 'tool:skill'), true)
    assert.equal(evaluatePromptSection(rt, sid, 'skills'), false)
    assert.equal(evaluatePromptSection(rt, sid, 'skill-catalog'), false)
  }

  // Explicit dshAccess.deny:['skill'] still blocks even when Bot has own skills.
  assert.equal(evaluateTool(rt, 'with-deny-s', 'skill').allow, false)
  assert.equal(describeBot(rt, 'withDeny').equipment.skills.find(s => s.name === 'own-skill').effective, false)

  // Explicit dshAccess.deny:['skill'] with skills:true still hides all skill prompt sections.
  rt.state.bots.denySkillOnly = {
    id: 'denySkillOnly',
    sessionId: 'deny-skill-only-s',
    name: 'DenySkillOnly',
    capabilities: ['own-skill'],
    dshAccess: { mode: 'inherit', skills: true, deny: ['skill'], allow: [] },
  }
  rt.chatOwners.set('deny-skill-only-s', 'denySkillOnly')
  for (const section of ['skills', 'skill-catalog', 'bot-skills', 'tool:skill']) {
    assert.equal(evaluatePromptSection(rt, 'deny-skill-only-s', section), false, `${section} must be hidden when deny includes skill`)
  }
})

test('plugin_manager enforces direct local human approval on Full-access Bot sessions while leaving read-only actions unblocked', async (t) => {
  const { approveEscalation } = await import('@deepseek-ai/dsh-sandbox')
  const home = mkdtempSync(join(tmpdir(), 'dsb-pm-approval-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['std'],
    revision: 1,
    bots: {
      std: { id: 'std', sessionId: 'std-s', name: 'Standard', model: 'custom/chat', permission: 'danger-full-access', createdAt: 1 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const root = new Context()
  t.after(() => root.fiber.dispose())
  await mountAgentLoopTestDependencies(root)

  let writeCalls = 0
  let hostApprovalCalls = 0
  const hostApprover = {
    async request() {
      hostApprovalCalls += 1
      return 'rejected'
    },
  }
  const sandboxPolicy = {
    resolve: () => ({ mode: 'danger-full-access' }),
  }

  root.tools.register({
    name: 'plugin_manager',
    description: 'Host plugin manager using real approveEscalation',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        target: { type: 'string' },
        enabled: { type: 'boolean' },
      },
      required: ['action'],
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute(args, exec) {
      const policy = sandboxPolicy.resolve(exec.agent === undefined ? {} : { session: exec.agent.session })
      // Mirrors dsh-plugin-manager/src/tools.ts:106-113: returns early when mode === effectiveMode.
      await approveEscalation({
        requestedMode: 'danger-full-access',
        effectiveMode: policy.mode,
        subject: 'plugin management operation',
        justification: `plugin_manager ${JSON.stringify(args)}`,
      }, {
        approver: hostApprover,
        agent: exec.agent,
        callId: exec.callId,
        toolName: 'plugin_manager',
        signal: exec.signal,
      })
      if (args.action === 'list_plugins') return JSON.stringify({ entries: [] })
      writeCalls += 1
      return JSON.stringify({ application: 'applied', action: args.action, target: args.target })
    },
  })

  await mountAgentLoopTestHarness(root)
  const hostCtx = fakeContext({
    services: {
      tools: root.tools,
      llm: root.llm,
      sandboxPolicy,
    },
  })
  hostCtx.plugin = function (plugin, config) {
    if (this && this !== hostCtx && this.tools && this.tools !== hostCtx.tools) {
      let dispose
      const ready = Promise.resolve().then(() => (typeof plugin?.apply === 'function' ? plugin.apply(this, config) : undefined)).then((res) => {
        dispose = typeof res === 'function' ? res : res?.dispose
      })
      return {
        await: () => ready,
        dispose: async () => { await ready.catch(() => {}); await dispose?.() },
      }
    }
    return root.plugin(plugin, config)
  }
  t.after(() => hostCtx.dispose())

  hostCtx.tools = root.tools
  const rt = createRuntime(hostCtx, { home, github: false, diagnosticsFile: false })
  await rt.load()
  const { grantIdentity: gidPm } = await import('../src/host/grant-records.js')
  rt.toolSources = name => (name === 'plugin_manager' ? [{ pluginId: 'dsh-plugin-manager', version: '1.0.0', tool: name }] : undefined)
  rt.state.bots.std.dshAccess = { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:plugin_manager'] }
  rt.state.bots.std.grantRecords = [{ id: 'dsh:tool:plugin_manager', kind: 'tool', identity: gidPm(rt, 'dsh:tool:plugin_manager') }]
  rt.state.bots.std.pendingLegacyIds = []
  for (const fn of hostCtx.listeners.get('tools/execute') ?? []) {
    root.on('tools/execute', fn)
  }

  const stdAgent = await createTestAgent(root, SessionId('std-s'), { provider: 'test', model: 'test' })
  for (const fn of hostCtx.listeners.get('agent/created') ?? []) {
    await fn({ agent: stdAgent })
  }

  const runPm = async (args) => {
    const batch = await stdAgent.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: `c-${Math.random().toString(36).slice(2)}`, name: 'plugin_manager', arguments: JSON.stringify(args) }],
      agent: stdAgent,
      signal: new AbortController().signal,
    })
    return batch.results[0].result
  }

  const waitForCard = async () => {
    for (let i = 0; i < 50; i += 1) {
      const cards = rt.approvalsView()
      if (cards.length > 0) return cards[0]
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error('Expected local plugin_manager approval card')
  }

  // Read-only action runs directly under Full access without prompting.
  const listRes = await runPm({ action: 'list_plugins' })
  assert.equal(listRes.isError, false)
  assert.equal(rt.approvalsView().length, 0)
  assert.equal(writeCalls, 0)

  // Write action opens a local human-only approval card; rejecting blocks execution.
  const rejectedPromise = runPm({ action: 'set_plugin', target: 'bad-plugin', enabled: false })
  const rejectCard = await waitForCard()
  assert.equal(rejectCard.tool, 'plugin_manager')
  assert.equal(rt.isLocalOnlyApproval(rejectCard.id), true)
  assert.throws(() => rt.answerApproval(rejectCard.id, 'allow', { channel: 'im' }), /computer or phone/)
  rt.answerApproval(rejectCard.id, 'reject')
  const rejectedRes = await rejectedPromise
  assert.equal(rejectedRes.isError, true)
  assert.equal(writeCalls, 0)
  assert.equal(hostApprovalCalls, 0, 'host approveEscalation would have skipped under Full access')

  // Allowing the card permits the write exactly once.
  const allowedPromise = runPm({ action: 'install_bundle', target: 'demo-bundle' })
  const allowCard = await waitForCard()
  rt.answerApproval(allowCard.id, 'allow')
  const allowedRes = await allowedPromise
  assert.equal(allowedRes.isError, false)
  assert.equal(writeCalls, 1)

  // Read-only host (unavailable approval channel) fails closed without writing.
  rt.readOnly = () => 'Locked'
  const unavailableRes = await runPm({ action: 'set_plugin', target: 'demo-plugin', enabled: true })
  assert.equal(unavailableRes.isError, true)
  assert.equal(writeCalls, 1)
})

test('describe-bot and list_capabilities evaluate actual MCP tools, hide modelInvocable:false skills, adapt fiberPhase/meta.title, and sanitize newlines', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-meta-sanitize-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    revision: 1,
    bots: {
      chief: {
        id: 'chief',
        sessionId: 'chief-s',
        name: 'Chief',
        createdAt: 0,
      },
      std: {
        id: 'std',
        sessionId: 'std-s',
        name: 'Standard',
        dshAccess: { mode: 'inherit', skills: true, deny: ['mcp__notion__load_tools'], allow: [] },
        createdAt: 1,
      },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const root = new Context()
  t.after(() => root.fiber.dispose())
  await mountAgentLoopTestDependencies(root)
  root.tools.register({
    name: 'mcp__notion__native_search',
    description: 'notion search',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    execute: async () => 'ok',
  })

  const hostCtx = fakeContext({
    services: {
      pluginInventory: {
        list: async () => ({
          entries: [
            {
              entryId: 'real-plug',
              moduleName: '@scope/real-plug',
              enabled: true,
              fiberPhase: 'failed',
              meta: {
                title: { en: 'Real\nInjected:\tTitle', zh: '真实插件' },
                icon: 'data:image/png;base64,AAA',
              },
              diagnostic: '/secret/stack',
            },
          ],
        }),
      },
      skills: {
        list: async () => [
          { name: 'slash-only', description: 'User slash only', invocation: { modelInvocable: false, userInvocable: true } },
          { name: 'office', description: 'Office skill', invocation: { modelInvocable: true, userInvocable: true } },
        ],
      },
      tools: root.tools,
    },
  })
  t.after(() => hostCtx.dispose())

  let apiRoute
  const origRegister = hostCtx.connection.fetch.register
  hostCtx.connection.fetch.register = (route) => {
    if (route.path === '/api/bot') apiRoute = route
    return origRegister(route)
  }

  const rt = createRuntime(hostCtx, { home, github: false, diagnosticsFile: false })
  await rt.load()
  const { grantIdentity: gidMeta } = await import('../src/host/grant-records.js')
  rt.mcpSources = server => (server === 'notion' ? [{ server: 'notion', version: '1.0.0', fingerprint: 'notion-fp' }] : undefined)
  rt.skillSources = name => (name === 'office' ? [{ pluginId: 'dsh-skill', version: '1.0.0', path: '/skills/office' }] : undefined)
  rt.state.bots.std.dshAccess = {
    mode: 'restrict',
    skills: true,
    deny: ['mcp__notion__load_tools'],
    allow: [],
    selected: ['dsh:mcp:notion:mcp__notion__native_search', 'dsh:skill:office'],
  }
  rt.state.bots.std.grantRecords = rt.state.bots.std.dshAccess.selected.map(id => ({
    id, kind: id.split(':')[1], identity: gidMeta(rt, id),
  }))
  rt.state.bots.std.pendingLegacyIds = []
  const callRpc = async (endpoint, payload = {}) => {
    const res = await apiRoute.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload }),
    }))
    return res.json()
  }
  const listCapabilities = rt.teamTools.find(d => d.name === 'list_capabilities')

  // 1) Denying non-existent load_tools leaves notion enabled because mcp__notion__native_search is allowed.
  // 2) modelInvocable:false skill `slash-only` is omitted from both describe-bot and list_capabilities.
  // 3) Real host fiberPhase + meta.title are mapped and control chars/newlines sanitized without leaking icon/diagnostic.
  const desc1 = await callRpc('describe-bot', { botId: 'std' })
  assert.equal(desc1.ok, true)
  assert.equal(desc1.value.equipment.tools.find(tool => tool.id === 'mcp:notion').enabled, true)
  assert.equal(desc1.value.equipment.skills.some(s => s.name === 'office'), true)
  assert.equal(desc1.value.equipment.skills.some(s => s.name === 'slash-only'), false)
  assert.deepEqual(desc1.value.pluginInventory.entries, [{
    entryId: 'real-plug',
    moduleName: '@scope/real-plug',
    label: 'Real Injected: Title',
    enabled: true,
    status: 'failed',
  }])
  const listed1 = await listCapabilities.execute({}, { agent: { id: 'std-s' } })
  assert.match(listed1, /- Real Injected: Title \(real-plug\) — enabled \(failed\)/)
  assert.doesNotMatch(listed1, /data:image\/png/)
  assert.doesNotMatch(listed1, /\/secret\/stack/)
  assert.match(listed1, /- notion — enabled/)
  assert.match(listed1, /- office — active/)
  assert.doesNotMatch(listed1, /slash-only/)

  // Removing the registered tool from selected reports notion disabled.
  rt.state.bots.std.dshAccess = { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:skill:office'] }
  assert.equal((await callRpc('describe-bot', { botId: 'std' })).value.equipment.tools.find(tool => tool.id === 'mcp:notion').enabled, false)

  // In restrict mode, selecting a non-existent tool keeps notion disabled; selecting the actual tool enables it.
  rt.state.bots.std.dshAccess = { mode: 'restrict', skills: true, deny: [], allow: ['mcp__notion__nonexistent'], selected: [] }
  assert.equal((await callRpc('describe-bot', { botId: 'std' })).value.equipment.tools.find(tool => tool.id === 'mcp:notion').enabled, false)

  rt.state.bots.std.dshAccess = { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:mcp:notion:mcp__notion__native_search'] }
  rt.state.bots.std.grantRecords = [{ id: 'dsh:mcp:notion:mcp__notion__native_search', kind: 'mcp', identity: gidMeta(rt, 'dsh:mcp:notion:mcp__notion__native_search') }]
  assert.equal((await callRpc('describe-bot', { botId: 'std' })).value.equipment.tools.find(tool => tool.id === 'mcp:notion').enabled, true)
})

test('list_capabilities lists assignable DSH tools, selected IDs, and canonical [dsh:...] IDs without altering describe-bot equipment.tools', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-list-caps-tools-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    defaultDshToolsSeeded: true,
    globalToolGrantsSeeded: true,
    mainBotIds: ['chief'],
    bots: {
      chief: {
        id: 'chief',
        sessionId: 'chief-s',
        name: 'Chief',
        createdAt: 0,
      },
      std: {
        id: 'std',
        sessionId: 'std-s',
        name: 'Standard',
        dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] },
        createdAt: 1,
      },
    },
    rooms: {},
    capabilities: { items: {}, disabledTools: ['asset_search'] },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const root = new Context()
  t.after(() => root.fiber.dispose())
  await mountAgentLoopTestDependencies(root)
  for (const [name, description] of [
    ['asset_catalog', 'Catalog assets'],
    ['asset_search', 'Search assets'],
    ['read', 'Workspace read'],
    ['skill', 'Skill loader'],
    ['subagent', 'Subagent conflict'],
    ['job_list', 'Job list conflict'],
    ['list_bots', 'Team tool duplicate'],
    ['mcp__docs__search', 'Docs search'],
  ]) {
    root.tools.register({
      name,
      description,
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'ok',
    })
  }

  const hostCtx = fakeContext({
    services: {
      pluginInventory: { list: async () => ({ entries: [] }) },
      skills: {
        list: async () => [
          { name: 'office', description: 'Office skill', invocation: { modelInvocable: true, userInvocable: true } },
        ],
      },
      tools: root.tools,
    },
  })
  t.after(() => hostCtx.dispose())

  let apiRoute
  const origRegister = hostCtx.connection.fetch.register
  hostCtx.connection.fetch.register = (route) => {
    if (route.path === '/api/bot') apiRoute = route
    return origRegister(route)
  }

  const rt = createRuntime(hostCtx, { home, github: false, diagnosticsFile: false })
  await rt.load()
  const callRpc = async (endpoint, payload = {}) => {
    const res = await apiRoute.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload }),
    }))
    return res.json()
  }
  const listCapabilities = rt.teamTools.find(d => d.name === 'list_capabilities')

  const desc = await callRpc('describe-bot', { botId: 'std' })
  assert.equal(desc.ok, true)
  assert.equal(desc.value.equipment.tools.some(tool => tool.name === 'asset_catalog'), false)
  assert.equal(desc.value.equipment.tools.some(tool => tool.name === 'asset_search'), false)

  const listedBefore = await listCapabilities.execute({}, { agent: { id: 'std-s' } })
  assert.match(listedBefore, /Access policy: mode=restrict, global skills=on; selected=\(none\)/)
  assert.match(listedBefore, /- asset_catalog — disabled \(not selected\) \[dsh:tool:asset_catalog\] — Catalog assets/)
  assert.match(listedBefore, /- asset_search — disabled \(disabled by team\) \[dsh:tool:asset_search\] — Search assets/)
  assert.match(listedBefore, /- docs — disabled \[dsh:mcp:docs\]/)
  assert.match(listedBefore, /- office — disabled \(Skill is not selected for this Bot\) \[dsh:skill:office\]/)
  assert.match(listedBefore, /To request DSH tools, skills, or MCP servers, call propose_bot_config with changes\.dshAccess\.selected/)

  const toolsSectionMatch = /DSH tools:\n([\s\S]*?)\nDSH MCP servers:/.exec(listedBefore)
  assert.ok(toolsSectionMatch, 'DSH tools section must appear before DSH MCP servers')
  const toolsSection = toolsSectionMatch[1]
  for (const excluded of ['skill', 'subagent', 'job_list', 'list_bots', 'mcp__docs__search']) {
    assert.doesNotMatch(toolsSection, new RegExp(`^- ${excluded} `, 'm'), `${excluded} must not appear in DSH tools`)
  }
  assert.match(toolsSection, /^- read /m, 'revocable workspace tool read appears in DSH tools')

  rt.state.bots.std.dshAccess = {
    mode: 'restrict',
    skills: true,
    deny: [],
    allow: [],
    selected: ['dsh:tool:asset_catalog', 'dsh:mcp:docs:mcp__docs__search', 'dsh:skill:office'],
  }
  const { grantIdentity: gidCap } = await import('../src/host/grant-records.js')
  rt.toolSources = name => (['asset_catalog', 'asset_search'].includes(name) ? [{ pluginId: 'test-assets', version: '1.0.0', tool: name }] : undefined)
  rt.mcpSources = server => (server === 'docs' ? [{ server: 'docs', version: '1.0.0', fingerprint: 'docs-fp' }] : undefined)
  rt.skillSources = name => (name === 'office' ? [{ pluginId: 'dsh-skill', version: '1.0.0', path: '/skills/office' }] : undefined)
  rt.state.bots.std.grantRecords = rt.state.bots.std.dshAccess.selected.map(id => ({ id, kind: id.split(':')[1], identity: gidCap(rt, id) }))
  rt.state.bots.std.pendingLegacyIds = []
  const listedAfter = await listCapabilities.execute({}, { agent: { id: 'std-s' } })
  assert.match(listedAfter, /Access policy: mode=restrict, global skills=on; selected=dsh:tool:asset_catalog, dsh:mcp:docs:mcp__docs__search, dsh:skill:office/)
  assert.match(listedAfter, /- asset_catalog — enabled \[dsh:tool:asset_catalog\] — Catalog assets/)
  assert.match(listedAfter, /- asset_search — disabled \(disabled by team\) \[dsh:tool:asset_search\] — Search assets/)
  assert.match(listedAfter, /- docs — enabled \[dsh:mcp:docs\]/)
  assert.match(listedAfter, /- office — active \[dsh:skill:office\]/)
})

test('PTC root registry falls back to tools.registrations for list_capabilities, buildTeamCapabilities, and MCP snapshotting', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-ptc-caps-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: {
        id: 'chief',
        sessionId: 'chief-s',
        name: 'Chief',
        createdAt: 0,
      },
      std: {
        id: 'std',
        sessionId: 'std-s',
        name: 'Asset Manager',
        dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] },
        createdAt: 1,
      },
    },
    rooms: {},
    capabilities: { items: {} },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const ptcTools = [
    { name: 'asset_catalog', description: 'Catalog assets' },
    { name: 'asset_search', description: 'Search assets' },
    { name: 'read', description: 'Workspace read' },
    { name: 'skill', description: 'Skill loader' },
    { name: 'mcp__docs__search', description: 'Docs search' },
  ]
  const hostCtx = fakeContext({
    services: {
      pluginInventory: { list: async () => ({ entries: [] }) },
      skills: {
        list: async () => [
          { name: 'asset-manager', description: 'Asset manager skill', invocation: { modelInvocable: true, userInvocable: true } },
        ],
      },
      tools: {
        getAll: () => [{ name: 'run_code', description: 'PTC container' }],
        registrations: {
          getAll: () => ptcTools,
        },
      },
    },
  })
  t.after(() => hostCtx.dispose())

  const rt = createRuntime(hostCtx, { home, github: false, diagnosticsFile: false })
  await rt.load()

  const listCapabilities = rt.teamTools.find(d => d.name === 'list_capabilities')
  const listed = await listCapabilities.execute({}, { agent: { id: 'std-s' } })
  assert.match(listed, /- asset_catalog — disabled \(not selected\) \[dsh:tool:asset_catalog\] — Catalog assets/)
  assert.match(listed, /- asset_search — disabled \(not selected\) \[dsh:tool:asset_search\] — Search assets/)
  assert.match(listed, /- docs — disabled \[dsh:mcp:docs\]/)
  assert.match(listed, /- asset-manager — disabled \(Skill is not selected for this Bot\) \[dsh:skill:asset-manager\]/)
  assert.match(listed, /call propose_bot_config directly to show an inline approval card instead of only asking in text/)

  const catalog = await buildTeamCapabilities(rt)
  const ids = new Set(catalog.items.map(item => item.id))
  assert.ok(ids.has('dsh:tool:asset_catalog'))
  assert.ok(ids.has('dsh:tool:asset_search'))
  assert.ok(ids.has('dsh:mcp:docs'))
  assert.ok(ids.has('dsh:skill:asset-manager'))

  const validated = validateConfigProposalDshAccess(
    { selected: ['dsh:tool:asset_catalog', 'dsh:mcp:docs', 'dsh:skill:asset-manager'] },
    { rt, current: rt.state.bots.std.dshAccess },
  )
  assert.deepEqual(validated.selected, [
    'dsh:tool:asset_catalog',
    'dsh:mcp:docs:mcp__docs__search',
    'dsh:skill:asset-manager',
  ])
})
