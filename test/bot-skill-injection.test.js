// Bot skill injection #01: test the real Standard skill row, not a lookalike tool.
// From the repository root (the default dev harness is rc.1):
// export DSH_HARNESS=$(mktemp -d)
// node -e "let p=require('./dev/harness/package.json'); for(const n of ['tool-skill','skill','agent-preset']) p.dependencies['@deepseek-ai/dsh-'+n]='0.4.0-rc.2'; require('node:fs').writeFileSync(process.env.DSH_HARNESS+'/package.json',JSON.stringify(p).replaceAll('0.4.0-rc.1','0.4.0-rc.2'))"
// npm install --prefix "$DSH_HARNESS" --ignore-scripts --no-fund --no-audit --prefer-online
// node --import ./test/harness-resolve.mjs --test --test-force-exit test/bot-skill-injection.test.js
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SkillRegistry } from '@deepseek-ai/dsh-skill'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const skip = resolve(process.env.DSH_HARNESS) === resolve(import.meta.dirname, '../dev/harness') && 'Requires isolated DSH rc.2 + tool-skill (see commands above)'
const first = 'probe-one'
const second = 'probe-two'
async function setup(t, { modelInvocable = true, userInvocable = true } = {}) {
  const { Loader } = await import('@deepseek-ai/cordis-plugin-loader')
  const { AgentPresetRegistry } = await import('@deepseek-ai/dsh-agent-preset-registry')
  const home = mkdtempSync(join(tmpdir(), 'bot-skills-'))
  const root = new Context()
  t.after(async () => {
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const calls = []
  class Adapter extends LlmAdapter {
    async listModels() { return [{ id: 'm', name: 'm', inputModalities: ['text'] }] }
    async resolveModel(provider, id) { return { provider, id, name: id, context: { contextWindow: 128000 }, inputModalities: ['text'] } }
    async *stream({ system, messages, tools }) {
      calls.push({ system, messages, tools })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.baseUrl = import.meta.resolve('@deepseek-ai/dsh-tool-skill')
  await root.plugin(Loader, { baseUrl: root.baseUrl })
  await mountAgentLoopTestDependencies(root, { workingDirectory: true })
  root.llm.registerAdapter(['mock'], new Adapter())
  await mountAgentLoopTestHarness(root)
  await root.plugin(SkillRegistry)
  await root.plugin(AgentPresetRegistry, { default: 'standard' })
  const presets = root.get('agentPresets')
  await presets.register({ id: 'standard', plugins: [{ id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' }] })
  const reads = []
  root.get('skills').registerProvider(() => ({
    name: 'probe',
    async list() {
      return [first, second].map(name => ({ name, description: `Summary ${name}`, source: 'bundled', provider: 'probe', rank: 100, locator: name, invocation: { modelInvocable, userInvocable } }))
    },
    async get(candidate) {
      reads.push(candidate.name)
      return { ...candidate, content: `BODY-${candidate.name}` }
    },
  }))
  root.provide('connection', fakeContext().connection)
  root.provide('sessionTitle', { rename: async () => {} })
  root.provide('workspaceRegistry', { get: () => ({ id: 'w', path: home }), list: () => [{ id: 'w', path: home }] })
  root.provide('sessionController', { resolveAgent: async id => ({ agent: root.agents.get(id) }), events: async () => ({ records: [], hasMore: false }) })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, workspaceId: 'w', mainBotIds: ['chief'], revision: 1,
    bots: {
      chief: { id: 'chief', sessionId: 'chief', name: 'Chief', createdAt: 1, model: 'mock/m' },
      member: { id: 'member', sessionId: 'member', name: 'Member', createdAt: 2, model: 'mock/m', dshAccess: { mode: 'restrict', skills: true, selected: [`dsh:skill:${first}`] } },
    },
    rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
  }))
  const rt = createRuntime(root, { home, github: false, memory: false, diagnosticsFile: false })
  rt.botModelServices.llm.registerAdapter(['mock'], new Adapter())
  await rt.load()
  const create = async sessionId => {
    const selection = { provider: 'mock', model: 'm' }
    const { agent } = await root.agents.create({
      sessionId, meta: { cwd: rt.isBotSession(sessionId) ? await rt.keepTeamFolder() : home, agentPreset: 'standard' },
      agentOptions: rt.isBotSession(sessionId) ? rt.botModelServices.encodeSelection(selection) : selection,
      setup: async ctx => { await presets.mount(ctx, 'standard') },
    })
    assert.equal(presets.composedPreset(agent.ctx), 'standard')
    return agent
  }
  const turn = async (agent, text) => {
    calls.length = reads.length = 0
    const done = new Promise(resolve => {
      const off = root.on('agent/status', event => {
        if (event.agent.id === agent.id && event.status === 'idle') { off(); resolve() }
      })
    })
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await done
    assert.ok(calls.length, `No request for ${agent.id}`)
    const { messages, tools } = calls.at(-1)
    const textOf = kind => messages.filter(m => m.source?.kind === kind).flatMap(m => m.content.map(b => b.text)).join('\n')
    const bot = textOf('system-prompt').split('# Bot skills\n').slice(1).flatMap(section =>
      [...section.split('\n\n')[0].matchAll(/^- (probe-\w+):/gm)].map(m => m[1]))
    const native = messages.filter(m => m.source?.kind === 'skill-catalog').at(-1)?.source.entries ?? []
    const names = [...bot, ...native.map(e => e.name).filter(n => n.startsWith('probe-'))].sort()
    return { names, body: textOf('skill-invocation'), user: textOf('user'), skill: tools.some(tool => tool.name === 'skill') }
  }
  return { create, turn, rt, reads, root }
}

test('Standard sessions retain their native catalog and user gestures', { skip }, async t => {
  const { create, turn, reads } = await setup(t)
  const call = await turn(await create('regular'), 'try /probe-two please')
  assert.deepEqual(call.names, [first, second])
  assert.match(call.body, /BODY-probe-two/)
  assert.deepEqual(reads, [second])
})

test('Bot requests expose selected skills once, including the next turn', { skip }, async t => {
  const { create, turn } = await setup(t)
  const agent = await create('member')
  for (const text of ['first turn', 'next turn']) {
    const call = await turn(agent, text)
    assert.equal(call.skill, true)
    assert.deepEqual(call.names, [first])
  }
})

test('Chief retains discovery without an explicit member selection', { skip }, async t => {
  const { create, turn } = await setup(t)
  assert.deepEqual((await turn(await create('chief'), 'discover')).names, [first, second])
})

test('Bot without host grants receives no host catalog entries', { skip }, async t => {
  const { create, turn, rt, reads } = await setup(t)
  rt.botOf('member').dshAccess.selected = []
  const call = await turn(await create('member'), '/probe-one')
  assert.deepEqual(call.names, [])
  assert.deepEqual(reads, [])
  assert.equal(call.body, '')
})

test('A pre-upgrade catalog stays in history but not in new Bot requests', { skip }, async t => {
  const { create, turn } = await setup(t)
  const agent = await create('member')
  const old = createUserMessage({
    source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: second, description: 'Old summary' }] },
    content: [{ type: 'text', text: '<available_skills>Old summary</available_skills>' }],
  })
  agent.session.append('user/message', old, { surfaceOp: 'append' })
  assert.deepEqual((await turn(agent, 'resume')).names, [first])
  assert.ok(agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data.id === old.id))
})

test('Bot tool rejects unselected names before loading the provider', { skip }, async t => {
  const { create, turn, reads, root } = await setup(t)
  const agent = await create('member')
  await turn(agent, 'hello')
  const tool = root.tools.get('skill', agent)
  const run = name => tool.execute({ name }, { agent, signal: new AbortController().signal })
  await assert.rejects(run(second), /not available/)
  assert.deepEqual(reads, [])
  assert.match(await run(first), /BODY-probe-one/)
  assert.deepEqual(reads, [first])
})

test('Bot user gestures respect grants before reading and preserve user prose', { skip }, async t => {
  const { create, turn, reads } = await setup(t)
  const text = 'try /probe-two then /probe-one and /unknown please'
  const agent = await create('member')
  const call = await turn(agent, text)
  assert.equal(call.user, text)
  assert.deepEqual(reads, [first])
  assert.match(call.body, /BODY-probe-one/)
  assert.doesNotMatch(call.body, /BODY-probe-two/)
  const skills = await agent.ctx.get('skills').list({ scope: agent })
  assert.equal(skills.find(s => s.name === second)?.provider, 'probe', 'no temporary mask after pre-step')
})

test('Bot model cannot read a selected user-only skill', { skip }, async t => {
  const { create, turn, root, reads } = await setup(t, { modelInvocable: false })
  const agent = await create('member')
  const call = await turn(agent, 'hello')
  assert.deepEqual(call.names, [])
  const tool = root.tools.get('skill', agent)
  if (tool) await assert.rejects(tool.execute({ name: first }, { agent, signal: new AbortController().signal }))
  assert.deepEqual(reads, [])
  assert.match((await turn(agent, '/probe-one')).body, /BODY-probe-one/)
})

test('Bot direct user gesture cannot load a model-only skill', { skip }, async t => {
  const { create, turn, reads } = await setup(t, { userInvocable: false })
  const call = await turn(await create('member'), '/probe-one')
  assert.equal(call.body, '')
  assert.deepEqual(reads, [])
})

test('Bot revocation drops a cached entry even if the scoped refresh fails', { skip }, async t => {
  const { create, turn, rt, root } = await setup(t)
  const selected = rt.botOf('member').dshAccess.selected
  selected.push(`dsh:skill:${second}`)
  const agent = await create('member')
  assert.deepEqual((await turn(agent, 'before')).names, [first, second])
  rt.botOf('member').dshAccess.selected = [`dsh:skill:${first}`]
  t.mock.method(root.get('skills'), 'list', async () => { throw new Error('simulated discovery failure') })
  await rt.syncBotSkillsScope(agent, { awaitReady: true })
  assert.deepEqual((await rt.listBotSkills(agent.id)).filter(s => s.name.startsWith('probe-')).map(s => s.name), [first])
  assert.deepEqual((await turn(agent, 'after')).names, [first])
})

test('Revoking the last grant clears the previous Bot section for later requests', { skip }, async t => {
  const { create, turn, rt } = await setup(t)
  const agent = await create('member')
  assert.deepEqual((await turn(agent, 'before')).names, [first])
  rt.botOf('member').dshAccess.selected = []
  await rt.syncBotSkillsScope(agent, { awaitReady: true })
  assert.deepEqual((await turn(agent, 'after')).names, [])
})
