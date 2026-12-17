import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
import { install as installAccessPolicy, evaluatePromptSection, evaluateTool } from '../src/host/bot-access-policy.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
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
  for (const botSkill of ['goal-grill', 'ds-bot-maintenance', 'ds-bot-manual', 'team-playbook']) {
    assert.equal(globalNames.includes(botSkill), false, `global skills must exclude ${botSkill}`)
    assert.equal(nativeNames.includes(botSkill), false, `native agent must exclude ${botSkill}`)
    assert.equal(stdNames.includes(botSkill), true, `std agent must see ${botSkill} on ctx.skills`)
    assert.equal(noskillNames.includes(botSkill), false, `dshAccess.skills:false agent must exclude ${botSkill}`)
  }

  // Fallback skill tool on 0.3.0-rc.2 (host lacks global `skill` tool):
  // - std loads both Bot-scoped and DSH native skills (`office`) via ctx.skills.
  // - priv loads Bot-owned skills cleanly without inheriting host global `office`.
  // - noskill blocks `skill` tool, `bot-skills` section, and `rt.listBotSkills`.
  const stdLoadedGoal = await runTool(stdAgent, 'skill', { name: 'goal-grill' })
  assert.equal(stdLoadedGoal.isError, false)
  assert.match(stdLoadedGoal.content[0].text, /<skill_content name="goal-grill">/)

  const stdLoadedOffice = await runTool(stdAgent, 'skill', { name: 'office' })
  assert.equal(stdLoadedOffice.isError, false)
  assert.match(stdLoadedOffice.content[0].text, /Use DSH native office tools/)

  // Fallback bot-web tools delegate through ctx.web without touching host ctx.credentials.
  const webSearchRes = await runTool(stdAgent, 'web_search', { queries: ['phase 3a'] })
  assert.equal(webSearchRes.isError, false)
  assert.match(webSearchRes.content[0].text, /ctx-web:phase 3a/)
  const webFetchRes = await runTool(stdAgent, 'web_fetch', { url: 'https://dsh.web/' })
  assert.equal(webFetchRes.isError, false)
  assert.match(webFetchRes.content[0].text, /ctx-web-page/)
  assert.equal(hostCredReads, 0)
  assert.equal(ctxWebCalls.search.length, 1)
  assert.equal(ctxWebCalls.fetch.length, 1)

  const privLoadedGoal = await runTool(privAgent, 'skill', { name: 'goal-grill' })
  assert.equal(privLoadedGoal.isError, false)
  const privDeniedOffice = await runTool(privAgent, 'skill', { name: 'office' })
  assert.equal(privDeniedOffice.isError, true)

  assert.equal(tools.get('skill', noskillAgent), undefined)
  assert.equal((await runTool(noskillAgent, 'skill', { name: 'goal-grill' })).isError, true)
  assert.deepEqual(await rt.listBotSkills('noskill-s'), [])

  const botSkillsSection = hostCtx.sections.get('bot-skills')
  assert.match(botSkillsSection.text({ agent: stdAgent }), /goal-grill/)
  assert.match(botSkillsSection.text({ agent: stdAgent }), /office/)
  assert.equal(botSkillsSection.text({ agent: noskillAgent }), '')
  assert.equal(evaluatePromptSection(rt, 'noskill-s', 'bot-skills'), false)
  assert.equal(evaluatePromptSection(rt, 'noskill-s', 'skill-catalog'), false)

  // Live toggle dshAccess.skills: false -> true dynamically mounts Bot skills on ctx.skills and enables `skill`.
  rt.state.bots.noskill.dshAccess.skills = true
  rt.syncScopedSession('noskill-s')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal((await namesOf(noskillAgent)).includes('goal-grill'), true)
  assert.ok(tools.get('skill', noskillAgent))

  // Disposing stdAgent unregisters its scoped SkillRegistry layer cleanly.
  await emitDisposed(stdAgent)
  await stdAgent.ctx.fiber.dispose()
  assert.equal((await namesOf(stdAgent)).includes('team-playbook'), false)
})

test('host with global dsh-tool-skill lets standard Bot inherit native skill without shadowing while gating restrict/private/skills:false', async (t) => {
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

  // Standard inherit Bot gets exact global native `skill` tool without shadowing and suppresses duplicate bot-skills prose.
  assert.equal(tools.get('skill', stdAgent), nativeSkillTool)
  const stdRes = await runTool(stdAgent, 'skill', { name: 'ds-bot-manual' })
  assert.equal(stdRes.isError, false)
  assert.match(JSON.stringify(stdRes.content), /native-dsh-skill:ds-bot-manual/)
  assert.equal(nativeCalls, 1)
  assert.equal(hostCtx.sections.get('bot-skills').text({ agent: stdAgent }), '')

  // Private & restrict Bots do NOT inherit native global `skill`; they use bot-skills's isolated fallback.
  assert.notEqual(tools.get('skill', privAgent), nativeSkillTool)
  assert.notEqual(tools.get('skill', restrictedAgent), nativeSkillTool)
  const privRes = await runTool(privAgent, 'skill', { name: 'goal-grill' })
  assert.equal(privRes.isError, false)
  assert.match(JSON.stringify(privRes.content), /Goal/i)
  assert.equal(nativeCalls, 1)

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

  const { home, root, tools, rt, runTool, emitCreated } = await setupRealDshRuntime(t, {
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
  const locCtx = fakeContext({ services: {} })
  t.after(() => locCtx.dispose())
  const locRt = {
    config: {},
    home,
    ctx: locCtx,
    botModelServices: { llm: locCtx.llm },
    state: rt.state,
    teamTools: [
      { name: 'ask_user' },
      { name: 'delegate_work' },
      { name: 'web_search' },
      { name: 'web_fetch' },
      { name: 'skill' },
    ],
    isBotSession: id => id === 'loc-s' || id === 'loc-noskill-s',
    selfOf: id => (id === 'loc-s' ? 'loc' : 'locNoSkill'),
    botOf: id => rt.state.bots[id],
    save: async () => {},
    warn: () => {},
  }
  installAccessPolicy(locRt)
  installLocalAgents(locRt)
  const adapter = locCtx.adapters?.[0]?.adapter
  assert.ok(adapter && typeof adapter.deps?.toolsFor === 'function')
  const toolOptions = { tools: [{ name: 'web_search' }, { name: 'web_fetch' }, { name: 'skill' }, { name: 'ask_user' }] }
  assert.deepEqual(
    adapter.deps.toolsFor(toolOptions, 'loc-s').map(tDef => tDef.name),
    ['web_search', 'skill', 'ask_user'],
  )
  assert.deepEqual(
    adapter.deps.toolsFor(toolOptions, 'loc-noskill-s').map(tDef => tDef.name),
    ['web_search', 'web_fetch', 'ask_user'],
  )

  // Verify legacy bundled office plugin/CLI artifacts remain removed in favor of DSH dsh-skill-office.
  assert.equal(existsSync(new URL('../office.js', import.meta.url)), false)
  assert.equal(existsSync(new URL('../src/host/office-skills.js', import.meta.url)), false)
  assert.equal(existsSync(new URL('../src/office', import.meta.url)), false)
})
