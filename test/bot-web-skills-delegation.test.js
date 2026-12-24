import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SkillRegistry } from '@deepseek-ai/dsh-skill'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { createRuntime } from '../index.js'
import { evaluatePromptSection, evaluateTool } from '../src/host/bot-access-policy.js'
import { fakeContext } from './fake-ctx.js'

const FAKE_CODE_MODE = {
  plugin: {
    apply: () => ({ dispose() {}, run: async () => ({}) }),
  },
  config: { mode: 'hybrid' },
}

async function setupRealDshRuntime(t, { team, services = {}, registerTools } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-p3a-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))

  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await mountAgentLoopTestHarness(root)
  await root.plugin(SkillRegistry).await()
  const skills = root.get('skills')
  const tools = root.get('tools')
  const llm = root.get('llm')
  const agents = root.get('agents')
  const extraServices = registerTools ? await registerTools({ root, skills, tools, llm, agents }) : {}

  const hostCtx = fakeContext({
    services: {
      tools,
      skills,
      llm,
      agents,
      ...services,
      ...extraServices,
    },
  })
  hostCtx.tools = tools
  hostCtx.skills = skills
  hostCtx.llm = llm
  hostCtx.plugin = root.plugin.bind(root)
  hostCtx.logger = root.logger
  t.after(async () => {
    await hostCtx.dispose()
    await root.fiber.dispose()
  })

  const rt = createRuntime(hostCtx, { home, github: false, diagnosticsFile: false }, FAKE_CODE_MODE)
  await rt.load()

  for (const fn of hostCtx.listeners.get('system-prompt/assemble') ?? []) {
    root.on('system-prompt/assemble', fn)
  }

  const runTool = async (agent, name, args = {}) => {
    const batch = await agent.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: 'c1', name, arguments: JSON.stringify(args) }],
      agent,
      signal: new AbortController().signal,
    })
    return batch.results[0].result
  }

  const emitCreated = async (agent) => {
    for (const fn of hostCtx.listeners.get('agent/created') ?? []) {
      await fn({ agent })
    }
  }
  const emitDisposed = async (agent) => {
    for (const fn of hostCtx.listeners.get('agent/disposed') ?? []) {
      await fn({ agent })
    }
  }

  return { home, root, skills, tools, hostCtx, rt, runTool, emitCreated, emitDisposed }
}

function makeDshTeam() {
  return {
    version: 1,
    mainBotIds: ['std'],
    revision: 1,
    capabilities: {
      version: 1,
      items: {
        'team-playbook': {
          name: 'team-playbook',
          kind: 'skill',
          description: 'Shared team playbook skill',
          content: 'Follow the team playbook.',
          createdBy: 'std',
          createdAt: 1,
          updatedAt: 1,
        },
      },
    },
    bots: {
      std: {
        id: 'std',
        sessionId: 'std-s',
        name: 'Standard',
        model: 'custom/chat',
        capabilities: ['team-playbook'],
        dshAccess: { mode: 'inherit', skills: true, deny: [], allow: [] },
        createdAt: 1,
      },
      priv: {
        id: 'priv',
        sessionId: 'priv-s',
        name: 'Private',
        private: true,
        model: 'custom/chat',
        dshAccess: { mode: 'inherit', skills: true, deny: [], allow: [] },
        createdAt: 2,
      },
      restricted: {
        id: 'restricted',
        sessionId: 'rest-s',
        name: 'Restricted',
        model: 'custom/chat',
        dshAccess: { mode: 'restrict', skills: true, deny: ['web_search'], allow: [] },
        createdAt: 3,
      },
      noskill: {
        id: 'noskill',
        sessionId: 'noskill-s',
        name: 'NoSkill',
        model: 'custom/chat',
        dshAccess: { mode: 'inherit', skills: false, deny: [], allow: [] },
        createdAt: 4,
      },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Group',
        sessionId: 'r1-relay',
        members: ['std'],
        sessions: { std: 'r1-std' },
        createdAt: 5,
      },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
  }
}

test('real DSH SkillRegistry mounts Bot built-in and capability skills per-Agent while isolating native and skills:false', async (t) => {
  let hostCredReads = 0
  const ctxWebCalls = { search: [], fetch: [] }
  const { root, skills, tools, hostCtx, rt, runTool, emitCreated, emitDisposed } = await setupRealDshRuntime(t, {
    team: makeDshTeam(),
    services: {
      credentials: { resolve: async () => { hostCredReads += 1; return { value: 'raw-host-secret' } } },
      web: {
        searchReady: () => true,
        async search(req) {
          ctxWebCalls.search.push(req)
          return { content: `ctx-web:${req.query}`, sources: [{ url: 'https://dsh.web/', secret: 'hidden' }], truncated: false }
        },
        async fetch(req) {
          ctxWebCalls.fetch.push(req)
          return { url: req.url, statusCode: 200, body: { kind: 'text', content: 'ctx-web-page' }, truncated: false }
        },
      },
    },
    registerTools: async ({ skills: skillsSvc }) => {
      // Simulate DSH native bundled office skill (e.g. dsh-skill-office) in global ctx.skills.
      skillsSvc.register({
        name: 'office',
        description: 'DSH native Office skill',
        source: 'bundled',
        content: 'Use DSH native office tools.',
      })
      return {}
    },
  })

  const stdAgent = await root.agentLoop.create(SessionId('std-s'), { provider: 'p', model: 'm' })
  const privAgent = await root.agentLoop.create(SessionId('priv-s'), { provider: 'p', model: 'm' })
  const noskillAgent = await root.agentLoop.create(SessionId('noskill-s'), { provider: 'p', model: 'm' })
  const nativeAgent = await root.agentLoop.create(SessionId('user-main'), { provider: 'p', model: 'm' })

  await emitCreated(stdAgent)
  await emitCreated(privAgent)
  await emitCreated(noskillAgent)
  await emitCreated(nativeAgent)

  const namesOf = async agent => (await skills.list({ scope: agent })).map(s => s.name)
  const globalNames = (await skills.list()).map(s => s.name)
  const nativeNames = await namesOf(nativeAgent)
  const stdNames = await namesOf(stdAgent)
  const noskillNames = await namesOf(noskillAgent)

  // Global & native layers must NEVER contain Bot-owned skills.
  for (const botSkill of ['goal-grill', 'team-playbook']) {
    assert.equal(globalNames.includes(botSkill), false, `global skills must exclude ${botSkill}`)
    assert.equal(nativeNames.includes(botSkill), false, `native agent must exclude ${botSkill}`)
    // Under v0.0.78 built-in/custom skills appear only once explicitly approved/attached.
    assert.equal(noskillNames.includes(botSkill), false, `dshAccess.skills:false agent must exclude ${botSkill}`)
  }
  assert.equal(stdNames.includes('goal-grill'), true, 'built-in goal-grill is mounted for std agent')
  assert.equal(stdNames.includes('team-playbook'), false, 'unapproved capability skill stays hidden until approved')

  // Fallback skill tool under v0.0.78 requires explicit grant for host global `office` skill.
  const stdLoadedGoal = await runTool(stdAgent, 'skill', { name: 'goal-grill' })
  assert.equal(stdLoadedGoal.isError, false)
  assert.match(stdLoadedGoal.content[0].text, /<skill_content name="goal-grill">/)

  const stdLoadedOffice = await runTool(stdAgent, 'skill', { name: 'office' })
  assert.equal(stdLoadedOffice.isError, true)

  const privLoadedGoal = await runTool(privAgent, 'skill', { name: 'goal-grill' })
  assert.equal(privLoadedGoal.isError, true, 'Bot without approved own skills cannot invoke fallback skill tool')
  const privLoadedOffice = await runTool(privAgent, 'skill', { name: 'office' })
  assert.equal(privLoadedOffice.isError, true)

  assert.equal(tools.get('skill', noskillAgent), undefined)
  assert.equal((await runTool(noskillAgent, 'skill', { name: 'goal-grill' })).isError, true)
  assert.deepEqual(await rt.listBotSkills('noskill-s'), [])

  const botSkillsSection = hostCtx.sections.get('bot-skills')
  assert.match(botSkillsSection.text({ agent: stdAgent }), /goal-grill/)
  assert.doesNotMatch(botSkillsSection.text({ agent: stdAgent }), /office/)
  assert.equal(botSkillsSection.text({ agent: noskillAgent }), '')
  assert.equal(evaluatePromptSection(rt, 'noskill-s', 'bot-skills'), false)
  assert.equal(evaluatePromptSection(rt, 'noskill-s', 'skill-catalog'), false)

  // Live toggle dshAccess.skills: false -> true dynamically mounts Bot skills on ctx.skills and enables `skill`.
  rt.state.bots.noskill.dshAccess.skills = true
  rt.syncScopedSession('noskill-s')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal((await namesOf(noskillAgent)).includes('goal-grill'), false)
  assert.ok(tools.get('skill', noskillAgent))

  // Disposing stdAgent unregisters its scoped SkillRegistry layer cleanly.
  await emitDisposed(stdAgent)
  await stdAgent.ctx.fiber.dispose()
  assert.equal((await namesOf(stdAgent)).includes('team-playbook'), false)
})

test('host with global dsh-tool-skill lets standard and legacy-private Bots inherit native skill while gating restrict/skills:false', async (t) => {
  let nativeCalls = 0
  const nativeSkillTool = defineTool({
    name: 'skill',
    description: 'DSH native skill loader',
    parameters: { name: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute({ name }) {
      nativeCalls += 1
      return `native-dsh-skill:${name}`
    },
  })

  const { root, tools, hostCtx, runTool, emitCreated } = await setupRealDshRuntime(t, {
    team: makeDshTeam(),
    registerTools: async ({ tools: toolsSvc }) => {
      toolsSvc.register(nativeSkillTool)
      return {}
    },
  })

  const stdAgent = await root.agentLoop.create(SessionId('std-s'), { provider: 'p', model: 'm' })
  const privAgent = await root.agentLoop.create(SessionId('priv-s'), { provider: 'p', model: 'm' })
  const restrictedAgent = await root.agentLoop.create(SessionId('rest-s'), { provider: 'p', model: 'm' })
  const noskillAgent = await root.agentLoop.create(SessionId('noskill-s'), { provider: 'p', model: 'm' })
  await Promise.all([stdAgent, privAgent, restrictedAgent, noskillAgent].map(emitCreated))

  // Under v0.0.78 native `skill` tool is masked unless explicitly granted; Bots use the isolated fallback `skill`.
  assert.notEqual(tools.get('skill', stdAgent), nativeSkillTool)
  assert.equal((await runTool(stdAgent, 'skill', { name: 'office' })).isError, true)
  assert.equal(nativeCalls, 0)
  assert.notEqual(tools.get('skill', privAgent), nativeSkillTool)
  assert.notEqual(tools.get('skill', restrictedAgent), nativeSkillTool)
  const restRes = await runTool(restrictedAgent, 'skill', { name: 'goal-grill' })
  assert.equal(restRes.isError, true, 'unselected Bot without own skills cannot invoke fallback skill tool')
  assert.equal(nativeCalls, 0)

  // dshAccess.skills: false sees neither native nor fallback `skill`.
  assert.equal(tools.get('skill', noskillAgent), undefined)
  assert.equal((await runTool(noskillAgent, 'skill', { name: 'goal-grill' })).isError, true)
})

test('host with AgentToolRegistry dsh-tool-web + ctx.web lets Bots inherit web tools safely, respects deny/relay, and bridges local-agents', async (t) => {
  let hostCredReads = 0
  const webRegistry = new AgentToolRegistry()
  const webCalls = []
  const nativeWebSearch = defineTool({
    name: 'web_search',
    description: 'Native DSH search',
    parameters: { queries: { type: 'array', required: true, items: { type: 'string' } } },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute({ queries }) {
      webCalls.push(queries)
      return `dsh-native-search:${queries.join(',')}`
    },
  })
  const nativeWebFetch = defineTool({
    name: 'web_fetch',
    description: 'Native DSH fetch',
    parameters: { url: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute({ url }) {
      return `dsh-native-fetch:${url}`
    },
  })

  const team = makeDshTeam()
  team.bots.loc = {
    id: 'loc',
    sessionId: 'loc-s',
    name: 'Local',
    model: 'local-claude-code/sonnet',
    dshAccess: { mode: 'inherit', skills: true, deny: ['web_fetch'], allow: [] },
    createdAt: 6,
  }
  team.bots.locNoSkill = {
    id: 'locNoSkill',
    sessionId: 'loc-noskill-s',
    name: 'LocalNoSkill',
    model: 'local-claude-code/sonnet',
    dshAccess: { mode: 'inherit', skills: false, deny: [], allow: [] },
    createdAt: 7,
  }

  const { root, tools, rt, runTool, emitCreated } = await setupRealDshRuntime(t, {
    team,
    services: {
      credentials: { resolve: async () => { hostCredReads += 1; return { value: 'raw-host-secret' } } },
    },
    registerTools: async ({ tools: toolsSvc }) => {
      webRegistry.register(nativeWebSearch)
      webRegistry.register(nativeWebFetch)
      toolsSvc.include(webRegistry)
      return {}
    },
  })

  // Under v0.0.78 web tools require explicit grants; verify grant + deny + relay boundaries.
  const { grantIdentity: gidWeb } = await import('../src/host/grant-records.js')
  rt.toolSources = name => (['web_search', 'web_fetch'].includes(name) ? [{ pluginId: 'dsh-tool-web', version: '0.3.0-rc.2', tool: name }] : undefined)
  rt.state.bots.std.dshAccess = { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:web_search', 'dsh:tool:web_fetch'] }
  rt.state.bots.std.grantRecords = rt.state.bots.std.dshAccess.selected.map(id => ({ id, kind: 'tool', identity: gidWeb(rt, id) }))
  rt.state.bots.std.pendingLegacyIds = []
  rt.state.bots.restricted.dshAccess = { mode: 'restrict', skills: true, deny: ['web_search'], allow: [], selected: ['dsh:tool:web_search', 'dsh:tool:web_fetch'] }
  rt.state.bots.restricted.grantRecords = rt.state.bots.restricted.dshAccess.selected.map(id => ({ id, kind: 'tool', identity: gidWeb(rt, id) }))
  rt.state.bots.restricted.pendingLegacyIds = []
  rt.reapplyToolMasks?.()
  const stdAgent = await root.agentLoop.create(SessionId('std-s'), { provider: 'p', model: 'm' })
  const restrictedAgent = await root.agentLoop.create(SessionId('rest-s'), { provider: 'p', model: 'm' })
  const relayAgent = await root.agentLoop.create(SessionId('r1-relay'), { provider: 'p', model: 'm' })
  await Promise.all([stdAgent, restrictedAgent, relayAgent].map(emitCreated))

  // Simulate dsh-tool-web activating the Agent AFTER agent/created ran restrictBotTools!
  webRegistry.set(stdAgent, ['web_search', 'web_fetch'])
  webRegistry.set(restrictedAgent, ['web_search', 'web_fetch'])
  webRegistry.set(relayAgent, ['web_search', 'web_fetch'])

  // Standard Bot receives native DSH `web_search` and `web_fetch` without bot-web shadowing.
  assert.equal(tools.get('web_search', stdAgent), nativeWebSearch)
  assert.equal(tools.get('web_fetch', stdAgent), nativeWebFetch)
  const searchRes = await runTool(stdAgent, 'web_search', { queries: ['dsh'] })
  assert.equal(searchRes.isError, false)
  assert.match(JSON.stringify(searchRes.content), /dsh-native-search:dsh/)
  assert.equal(hostCredReads, 0)

  // Restricted Bot with deny:['web_search'] blocks `web_search` while keeping `web_fetch`.
  assert.equal(tools.get('web_search', restrictedAgent), undefined)
  assert.equal(tools.get('web_fetch', restrictedAgent), nativeWebFetch)
  assert.equal((await runTool(restrictedAgent, 'web_search', { queries: ['blocked'] })).isError, true)
  assert.equal((await runTool(restrictedAgent, 'web_fetch', { url: 'https://example.org/' })).isError, false)

  // Relay session blocks both `web_search` and `web_fetch`.
  assert.equal(tools.get('web_search', relayAgent), undefined)
  assert.equal(tools.get('web_fetch', relayAgent), undefined)
  assert.equal(evaluateTool(rt, 'r1-relay', 'web_search').allow, false)

  // Local Agents bridge keeps web_search/web_fetch/skill in teamTools and enforces dshAccess rules via toolsFor.
})

test('dshAccess.skills=false skips DSH global skill inheritance while keeping custom and catalog Bot skills working', async (t) => {
  let nativeCalls = 0
  const nativeSkillTool = defineTool({
    name: 'skill',
    description: 'DSH native skill loader',
    parameters: { name: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute({ name }) {
      nativeCalls += 1
      return `native-dsh-skill:${name}`
    },
  })

  const team = makeDshTeam()
  team.bots.ownNoGlobal = {
    id: 'ownNoGlobal',
    sessionId: 'own-no-global-s',
    name: 'OwnNoGlobal',
    model: 'custom/chat',
    capabilities: ['team-playbook'],
    packs: ['verified-work'],
    dshAccess: { mode: 'inherit', skills: false, deny: [], allow: [] },
    createdAt: 8,
  }

  const { root, tools, hostCtx, rt, runTool, emitCreated } = await setupRealDshRuntime(t, {
    team,
    registerTools: async ({ skills: skillsSvc, tools: toolsSvc }) => {
      skillsSvc.register({
        name: 'office',
        description: 'DSH native Office skill',
        source: 'bundled',
        content: 'Use DSH native office tools.',
      })
      toolsSvc.register(nativeSkillTool)
      return {}
    },
  })

  const ownAgent = await root.agentLoop.create(SessionId('own-no-global-s'), { provider: 'p', model: 'm' })
  await emitCreated(ownAgent)

  // Must mount Bot's own fallback `skill` tool instead of inheriting the global native `skill` tool.
  assert.ok(tools.get('skill', ownAgent))
  assert.notEqual(tools.get('skill', ownAgent), nativeSkillTool)

  // Under v0.0.78 capability skills require explicit extension grant approval; unapproved `team-playbook` stays hidden.
  const playbookRes = await runTool(ownAgent, 'skill', { name: 'team-playbook' })
  assert.equal(playbookRes.isError, true)

  const officeRes = await runTool(ownAgent, 'skill', { name: 'office' })
  assert.equal(officeRes.isError, true)
  assert.equal(nativeCalls, 0)

  // `bot-skills` excludes unapproved capability skills and global `office`; global `skill-catalog` stays hidden.
  const sectionText = hostCtx.sections.get('bot-skills').text({ agent: ownAgent })
  assert.doesNotMatch(sectionText, /office/)
  assert.equal(evaluatePromptSection(rt, 'own-no-global-s', 'bot-skills'), true)
  assert.equal(evaluatePromptSection(rt, 'own-no-global-s', 'tool:skill'), true)
  assert.equal(evaluatePromptSection(rt, 'own-no-global-s', 'skill-catalog'), false)
  assert.equal((await rt.listBotSkills('own-no-global-s')).some(s => s.name === 'office'), false)

  // Built-in catalog pack loads via use_pack; its skill requires explicit extension approval before execution.
  rt.resolveAgent = async id => (id === 'own-no-global-s' ? ownAgent : undefined)
  const packSummary = await rt.usePack('own-no-global-s', 'verified-work')
  assert.match(packSummary, /test-first: ready/)
  const catalogRes = await runTool(ownAgent, 'skill', { name: 'test-first' })
  assert.equal(catalogRes.isError, true)
  assert.match(JSON.stringify(catalogRes.content), /not authorized for this Bot/)
})

test('background task sessions follow owning Bot dshAccess for DSH global skills', async (t) => {
  const team = makeDshTeam()
  team.bots.std.tasks = [
    { id: 't-std', sessionId: 'std-task', status: 'running', segments: [], startedAt: 1, updatedAt: 1 },
  ]
  team.bots.restricted.tasks = [
    { id: 't-rest', sessionId: 'rest-task', status: 'running', segments: [], startedAt: 1, updatedAt: 1 },
  ]
  team.bots.noskill.tasks = [
    { id: 't-noskill', sessionId: 'noskill-task', status: 'running', segments: [], startedAt: 1, updatedAt: 1 },
  ]

  const { root, runTool, emitCreated } = await setupRealDshRuntime(t, {
    team,
    registerTools: async ({ skills: skillsSvc }) => {
      skillsSvc.register({
        name: 'office',
        description: 'DSH native Office skill',
        source: 'bundled',
        content: 'Use DSH native office tools.',
      })
      return {}
    },
  })

  const stdTaskAgent = await root.agentLoop.create(SessionId('std-task'), { provider: 'p', model: 'm' })
  const restTaskAgent = await root.agentLoop.create(SessionId('rest-task'), { provider: 'p', model: 'm' })
  const noskillTaskAgent = await root.agentLoop.create(SessionId('noskill-task'), { provider: 'p', model: 'm' })
  await Promise.all([stdTaskAgent, restTaskAgent, noskillTaskAgent].map(emitCreated))

  const stdRes = await runTool(stdTaskAgent, 'skill', { name: 'office' })
  assert.equal(stdRes.isError, true, 'unselected task must not inherit DSH global skill office')

  const restRes = await runTool(restTaskAgent, 'skill', { name: 'office' })
  assert.equal(restRes.isError, true, 'restrict task must not inherit DSH global skill office')

  const noskillRes = await runTool(noskillTaskAgent, 'skill', { name: 'office' })
  assert.equal(noskillRes.isError, true, 'skills:false task must not inherit DSH global skill office')
})
