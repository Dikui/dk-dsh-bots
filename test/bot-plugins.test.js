import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createTestAgent, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

class MockAdapter extends LlmAdapter {
  async resolveModel(provider, id) {
    return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
  }
  async *stream() {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const makeToolDef = (name, value = `ok:${name}`) => defineTool({
  name,
  description: `Test Bot tool ${name}`,
  parameters: {},
  output: { schema: { type: 'string' }, render: (_args, v) => [{ type: 'text', text: String(v) }] },
  async execute() { return value },
})

const makeSkillProvider = (providerName, skillName, content = 'skill body') => (control) => {
  void control?.invalidate
  return {
    name: providerName,
    list: async () => [{
      name: skillName,
      description: `Skill ${skillName}`,
      invocation: { modelInvocable: true, userInvocable: true },
      source: 'runtime',
      rank: 400,
      locator: skillName,
    }],
    get: async item => ({ ...item, content }),
  }
}

function makeTeamState(extra = {}) {
  return {
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', sessionId: 'b1-s', name: 'Chief', role: 'Lead', model: 'bp-test/chat', createdAt: 1 },
      b2: { id: 'b2', sessionId: 'b2-s', name: 'Worker', role: 'Helper', model: 'bp-test/chat', createdAt: 2 },
      ...(extra.bots ?? {}),
    },
    rooms: extra.rooms ?? {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
}

async function createRealHarness({ state = makeTeamState(), config = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dk-bot-plugins-'))
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state))
  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await mountAgentLoopTestHarness(root)
  await root.plugin(SkillRegistry)
  root.llm.registerAdapter(['bp-test'], new MockAdapter())

  // Real Cordis host bridge: route registrations, `provide`, `isolate`, and `plugin`
  // onto the live Cordis root so `mountPlugin` exercises true Cordis 4.2 isolation.
  const hostCtx = fakeContext()
  hostCtx[Symbol.for('cordis.root')] = root
  hostCtx.tools = root.tools
  hostCtx.systemPrompt = root.systemPrompt
  hostCtx.skills = root.skills
  hostCtx.llm = root.llm
  hostCtx.provide = (key, value) => root.provide(key, value)
  hostCtx.isolate = name => root.isolate(name)
  hostCtx.plugin = (plugin, cfg) => root.plugin(plugin, cfg)
  hostCtx.inject = (deps, cb) => root.inject(deps, cb)
  const baseGet = hostCtx.get
  hostCtx.get = (name) => {
    try {
      const fromRoot = root.get(name)
      if (fromRoot !== undefined) return fromRoot
    } catch {}
    return baseGet(name)
  }

  const warnings = []
  const rt = createRuntime(hostCtx, { home: dir, memory: false, edgeAddonPollMs: 0, ...config })
  const origWarn = rt.warn
  rt.warn = (...args) => { warnings.push(args); return origWarn?.(...args) }
  await rt.load()
  await rt.botPlugins?.ready

  const notifyCreated = async (agent) => {
    for (const fn of hostCtx.listeners.get('agent/created') ?? []) {
      await fn({ agent })
    }
  }

  const createAgent = async (sessionId) => {
    const agent = await createTestAgent(root, SessionId(sessionId), { provider: 'bp-test', model: 'chat' })
    await notifyCreated(agent)
    return agent
  }

  const cleanup = async () => {
    await hostCtx.dispose()
    await root.stop?.()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  }

  return { dir, root, hostCtx, rt, warnings, createAgent, notifyCreated, cleanup, dkBots: root.get('dkBots') }
}

const toolNamesOf = (root, agent) => root.tools.getAll(agent).map(tool => tool?.name)

async function promptTextOf(root, agent) {
  const assembly = await root.systemPrompt.assemble(agent === undefined ? {} : { agent, scope: agent, session: agent.session })
  return {
    sectionNames: (assembly?.sections ?? []).map(s => s?.name),
    contextNames: (assembly?.contexts ?? []).map(c => c?.name),
    sectionTexts: (assembly?.sections ?? []).map(s => `${s?.name}:${s?.text ?? ''}`),
    contextTexts: (assembly?.contexts ?? []).map(c => `${c?.name}:${c?.text ?? ''}`),
  }
}

test('real Cordis mountPlugin isolates tools, prompt sections/contexts, skills, and guards to Bots only', async (t) => {
  const env = await createRealHarness()
  t.after(env.cleanup)

  const nativeAgent = await env.createAgent('native-s')
  const bot1 = await env.createAgent('b1-s')
  const bot2 = await env.createAgent('b2-s')

  const samplePlugin = {
    name: 'sample-bot-only',
    inject: ['tools', 'systemPrompt', 'skills'],
    apply(ctx) {
      ctx.tools.register(makeToolDef('bot_only_tool', 'hello-bot'))
      ctx.systemPrompt.section({
        name: 'bot-only-section',
        order: 10360,
        interpolate: false,
        text: 'BOT_ONLY_SECTION_MARKER',
      })
      ctx.systemPrompt.context({
        name: 'bot-only-context',
        order: 1010,
        text: 'BOT_ONLY_CONTEXT_MARKER',
      })
      ctx.skills.registerProvider(makeSkillProvider('sample-bot-skills', 'bot-only-skill', 'BOT_ONLY_SKILL_BODY'))
    },
  }

  const handle = env.dkBots.mountPlugin(samplePlugin)
  await handle.await()
  await env.rt.syncBotSkillsScope?.('b1-s', bot1, { awaitReady: true })
  await env.rt.syncBotSkillsScope?.('b2-s', bot2, { awaitReady: true })

  // Bots see everything registered by the plugin
  assert.ok(toolNamesOf(env.root, bot1).includes('bot_only_tool'))
  assert.ok(toolNamesOf(env.root, bot2).includes('bot_only_tool'))

  const b1Prompt = await promptTextOf(env.root, bot1)
  const b2Prompt = await promptTextOf(env.root, bot2)
  assert.ok(b1Prompt.sectionNames.includes('bot-only-section'))
  assert.ok(b1Prompt.contextNames.includes('bot-only-context'))
  assert.ok(b1Prompt.sectionTexts.some(line => line.includes('BOT_ONLY_SECTION_MARKER')))
  assert.ok(b1Prompt.contextTexts.some(line => line.includes('BOT_ONLY_CONTEXT_MARKER')))
  assert.ok(b2Prompt.sectionNames.includes('bot-only-section'))
  assert.ok(b2Prompt.contextNames.includes('bot-only-context'))

  const b1Skills = (await env.root.skills.list({ scope: bot1 })).map(s => s.name)
  const b2Skills = (await env.root.skills.list({ scope: bot2 })).map(s => s.name)
  assert.ok(b1Skills.includes('bot-only-skill'), `expected bot-only-skill in ${b1Skills.join(', ')}`)
  assert.ok(b2Skills.includes('bot-only-skill'), `expected bot-only-skill in ${b2Skills.join(', ')}`)

  // Ordinary DSH sessions and global scope see NOTHING from the Bot plugin
  assert.equal(toolNamesOf(env.root, undefined).includes('bot_only_tool'), false)
  assert.equal(toolNamesOf(env.root, nativeAgent).includes('bot_only_tool'), false)

  const globalPrompt = await promptTextOf(env.root, undefined)
  const nativePrompt = await promptTextOf(env.root, nativeAgent)
  assert.equal(globalPrompt.sectionTexts.some(line => line.includes('BOT_ONLY_SECTION_MARKER')), false)
  assert.equal(globalPrompt.contextTexts.some(line => line.includes('BOT_ONLY_CONTEXT_MARKER')), false)
  assert.equal(nativePrompt.sectionTexts.some(line => line.includes('BOT_ONLY_SECTION_MARKER')), false)
  assert.equal(nativePrompt.contextTexts.some(line => line.includes('BOT_ONLY_CONTEXT_MARKER')), false)

  const globalSkills = (await env.root.skills.list()).map(s => s.name)
  const nativeSkills = (await env.root.skills.list({ scope: nativeAgent })).map(s => s.name)
  assert.equal(globalSkills.includes('bot-only-skill'), false)
  assert.equal(nativeSkills.includes('bot-only-skill'), false)

  // Metadata lists the mounted plugin and all its contributions
  const inventory = env.dkBots.listBotPlugins()
  assert.deepEqual(inventory.plugins, [{ id: 'sample-bot-only', name: 'sample-bot-only', status: 'mounted' }])
  assert.deepEqual(inventory.tools, [{ name: 'bot_only_tool', pluginId: 'sample-bot-only' }])
  assert.deepEqual(inventory.promptSections, [{ name: 'bot-only-section', pluginId: 'sample-bot-only' }])
  assert.deepEqual(inventory.promptContexts, [{ name: 'bot-only-context', pluginId: 'sample-bot-only' }])
  assert.equal(inventory.skillProviders.length, 1)
  assert.equal(inventory.skillProviders[0].pluginId, 'sample-bot-only')

  // Disposing removes everything cleanly and idempotently
  await handle.dispose()
  await handle.dispose()

  assert.equal(toolNamesOf(env.root, bot1).includes('bot_only_tool'), false)
  assert.equal(toolNamesOf(env.root, bot2).includes('bot_only_tool'), false)
  const b1PromptAfter = await promptTextOf(env.root, bot1)
  assert.equal(b1PromptAfter.sectionNames.includes('bot-only-section'), false)
  assert.equal(b1PromptAfter.contextNames.includes('bot-only-context'), false)
  const b1SkillsAfter = (await env.root.skills.list({ scope: bot1 })).map(s => s.name)
  assert.equal(b1SkillsAfter.includes('bot-only-skill'), false)
  assert.deepEqual(env.dkBots.listBotPlugins().plugins, [])
  assert.deepEqual(env.dkBots.listBotPlugins().tools, [])
})

test('direct dkBots primitives share across live & future Bots, respect dshAccess.deny, block relays, and reject conflicts', async (t) => {
  const state = makeTeamState({
    bots: {
      b2: {
        id: 'b2',
        sessionId: 'b2-s',
        name: 'Denied',
        role: 'Restricted',
        model: 'bp-test/chat',
        dshAccess: { mode: 'inherit', skills: true, deny: ['shared_bot_tool'], allow: [] },
        createdAt: 2,
      },
      b3: { id: 'b3', sessionId: 'b3-s', name: 'Late', role: 'Later', model: 'bp-test/chat', createdAt: 3 },
    },
    rooms: {
      room1: { id: 'room1', name: 'Desk', members: ['b1'], admin: 'b1', mode: 'everyone', sessions: {}, seq: 0, log: [] },
    },
  })
  const env = await createRealHarness({ state })
  t.after(env.cleanup)

  const bot1 = await env.createAgent('b1-s')
  const bot2 = await env.createAgent('b2-s')
  const relay = await env.createAgent('room1')
  const nativeAgent = await env.createAgent('native-s')

  const undoTool = env.dkBots.registerTool(makeToolDef('shared_bot_tool'))
  const undoKeep = env.dkBots.registerTool(makeToolDef('keep_bot_tool'))
  const undoSkill = env.dkBots.registerSkillProvider(makeSkillProvider('direct-provider', 'direct-skill', 'direct body'))
  const undoSection = env.dkBots.registerPromptSection({
    name: 'direct-section',
    order: 10370,
    interpolate: false,
    text: 'DIRECT_SECTION_MARKER',
  })

  // Late-created Bot also receives the shared tool
  const bot3 = await env.createAgent('b3-s')
  await env.rt.syncBotSkillsScope?.('b1-s', bot1, { awaitReady: true })
  await env.rt.syncBotSkillsScope?.('b3-s', bot3, { awaitReady: true })

  // Bot1 & Bot3 see shared_bot_tool; Bot2 has it denied via dshAccess.deny
  assert.ok(toolNamesOf(env.root, bot1).includes('shared_bot_tool'))
  assert.ok(toolNamesOf(env.root, bot3).includes('shared_bot_tool'))
  assert.equal(toolNamesOf(env.root, bot2).includes('shared_bot_tool'), false)
  assert.ok(toolNamesOf(env.root, bot2).includes('keep_bot_tool'))

  // Relay and ordinary DSH sessions do not see Bot tools, prompts, or skills
  assert.equal(toolNamesOf(env.root, relay).includes('shared_bot_tool'), false)
  assert.equal(toolNamesOf(env.root, nativeAgent).includes('shared_bot_tool'), false)
  assert.equal((await promptTextOf(env.root, relay)).sectionTexts.some(l => l.includes('DIRECT_SECTION_MARKER')), false)
  assert.equal((await promptTextOf(env.root, nativeAgent)).sectionTexts.some(l => l.includes('DIRECT_SECTION_MARKER')), false)
  assert.equal((await env.root.skills.list({ scope: relay })).map(s => s.name).includes('direct-skill'), false)
  assert.equal((await env.root.skills.list({ scope: nativeAgent })).map(s => s.name).includes('direct-skill'), false)
  assert.ok((await env.root.skills.list({ scope: bot1 })).map(s => s.name).includes('direct-skill'))
  assert.ok((await env.root.skills.list({ scope: bot3 })).map(s => s.name).includes('direct-skill'))

  // Duplicate and reserved/hard-conflict names are rejected
  assert.throws(() => env.dkBots.registerTool(makeToolDef('shared_bot_tool')), /already registered/)
  assert.throws(() => env.dkBots.registerTool(makeToolDef('group_relay')), /reserved|conflict/)
  assert.throws(() => env.dkBots.registerTool(makeToolDef('run_code')), /reserved|conflict/)
  assert.throws(() => env.dkBots.registerTool(makeToolDef('subagent')), /reserved|conflict/)
  assert.throws(() => env.dkBots.registerTool(makeToolDef('ask_user_question')), /reserved|conflict/)
  assert.throws(() => env.dkBots.registerTool(makeToolDef('exit_plan_mode')), /reserved|conflict/)

  // Idempotent individual disposal leaves sibling tools untouched
  undoTool()
  undoTool()
  undoSkill()
  undoSkill()
  undoSection()
  undoSection()
  assert.equal(toolNamesOf(env.root, bot1).includes('shared_bot_tool'), false)
  assert.equal(toolNamesOf(env.root, bot3).includes('shared_bot_tool'), false)
  assert.ok(toolNamesOf(env.root, bot1).includes('keep_bot_tool'))
  assert.equal((await env.root.skills.list({ scope: bot1 })).map(s => s.name).includes('direct-skill'), false)
  assert.equal((await promptTextOf(env.root, bot1)).sectionNames.includes('direct-section'), false)
  undoKeep()
})

test('config.botPlugins loads inline and file-specifier plugins, skips disabled, isolates failures, and disposes on shutdown', async (t) => {
  const pluginDir = mkdtempSync(join(tmpdir(), 'dk-bot-plugin-mod-'))
  t.after(() => rmSync(pluginDir, { recursive: true, force: true }))
  const pluginFile = join(pluginDir, 'temp-bot-plugin.mjs')
  writeFileSync(pluginFile, `
    export const name = 'file-bot-plugin'
    export const inject = ['tools', 'systemPrompt']
    export function apply(ctx, cfg) {
      ctx.tools.register({
        name: cfg.toolName || 'file_bot_tool',
        description: 'from file plugin',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
        async execute() { return 'file-ok' },
      })
      ctx.systemPrompt.section({
        name: 'file-bot-section',
        order: 10380,
        interpolate: false,
        text: 'FILE_BOT_SECTION',
      })
    }
  `)

  const env = await createRealHarness({
    config: {
      botPlugins: [
        {
          id: 'inline-ok',
          plugin: {
            inject: ['tools'],
            apply(ctx) { ctx.tools.register(makeToolDef('inline_bot_tool')) },
          },
        },
        { id: 'disabled-one', name: 'nonexistent-disabled', disabled: true },
        { id: 'broken-one', name: join(pluginDir, 'does-not-exist.mjs') },
        { id: 'file-one', name: pluginFile, config: { toolName: 'loaded_file_tool' } },
      ],
    },
  })
  t.after(async () => {
    await env.root.stop?.()
    rmSync(env.dir, { recursive: true, force: true, maxRetries: 5 })
  })

  const bot1 = await env.createAgent('b1-s')
  const nativeAgent = await env.createAgent('native-s')

  assert.ok(toolNamesOf(env.root, bot1).includes('inline_bot_tool'))
  assert.ok(toolNamesOf(env.root, bot1).includes('loaded_file_tool'))
  assert.equal(toolNamesOf(env.root, nativeAgent).includes('inline_bot_tool'), false)
  assert.equal(toolNamesOf(env.root, nativeAgent).includes('loaded_file_tool'), false)
  assert.ok((await promptTextOf(env.root, bot1)).sectionTexts.some(l => l.includes('FILE_BOT_SECTION')))
  assert.equal((await promptTextOf(env.root, nativeAgent)).sectionTexts.some(l => l.includes('FILE_BOT_SECTION')), false)

  const records = new Map(env.dkBots.listBotPlugins().plugins.map(p => [p.id, p]))
  assert.equal(records.get('inline-ok')?.status, 'mounted')
  assert.equal(records.get('disabled-one')?.status, 'disabled')
  assert.equal(records.get('broken-one')?.status, 'failed')
  assert.equal(records.get('file-one')?.status, 'mounted')
  assert.ok(env.warnings.some(args => String(args[0]).includes('bot plugin')))

  // Disposing hostCtx tears down all configured Bot plugins
  await env.hostCtx.dispose()
  assert.equal(toolNamesOf(env.root, bot1).includes('inline_bot_tool'), false)
  assert.equal(toolNamesOf(env.root, bot1).includes('loaded_file_tool'), false)
  assert.equal((await promptTextOf(env.root, bot1)).sectionNames.includes('file-bot-section'), false)
})

test('mountPlugin tools.guard only fires for Bot sessions and never blocks ordinary DSH sessions', async (t) => {
  const { grantIdentity } = await import('../src/host/grant-records.js')
  const env = await createRealHarness()
  t.after(env.cleanup)

  env.rt.toolSources = name => (name === 'guarded_sample_tool' ? [{ pluginId: 'test-guard', version: '1.0.0', tool: name }] : undefined)
  env.rt.state.bots.b1.dshAccess = { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:guarded_sample_tool'] }
  env.rt.state.bots.b1.grantRecords = [{ id: 'dsh:tool:guarded_sample_tool', kind: 'tool', identity: grantIdentity(env.rt, 'dsh:tool:guarded_sample_tool') }]
  env.rt.state.bots.b1.pendingLegacyIds = []

  const nativeAgent = await env.createAgent('native-s')
  const bot1 = await env.createAgent('b1-s')
  const seen = []

  const guardTool = makeToolDef('guarded_sample_tool', 'ran')
  const removeGlobal = env.root.tools.register(guardTool)
  t.after(removeGlobal)

  const handle = env.dkBots.mountPlugin({
    name: 'bot-guard-only',
    inject: ['tools'],
    apply(ctx) {
      ctx.tools.guard((exec) => {
        seen.push(`${exec.agent?.id}:${exec.toolName ?? exec.name}`)
        if (exec.toolName === 'guarded_sample_tool' || exec.name === 'guarded_sample_tool') {
          return { reason: 'blocked-for-bots-only' }
        }
        return undefined
      })
    },
  })
  await handle.await()

  const runExec = agent => env.root.tools.execute({
    agent,
    calls: [{
      type: 'tool-call',
      id: `c-${agent.id}`,
      name: 'guarded_sample_tool',
      arguments: '{}',
    }],
    signal: AbortSignal.timeout(5000),
  })

  const nativeRes = await runExec(nativeAgent)
  const botRes = await runExec(bot1)
  const nativeText = JSON.stringify(nativeRes?.results ?? nativeRes)
  const botText = JSON.stringify(botRes?.results ?? botRes)
  assert.doesNotMatch(nativeText, /blocked-for-bots-only/)
  assert.match(nativeText, /ran/)
  assert.match(botText, /blocked-for-bots-only/)
  assert.ok(seen.length >= 1)
  assert.ok(seen.every(item => item.startsWith('b1-s:')))

  await handle.dispose()
})

test('mountPlugin tools.has reflects live DSH ToolsService visibility via get()', async (t) => {
  const env = await createRealHarness()
  t.after(env.cleanup)
  const nativeAgent = await env.createAgent('native-s')
  const bot1 = await env.createAgent('b1-s')
  let checked
  const handle = env.dkBots.mountPlugin({
    name: 'bot-tools-has-check',
    inject: ['tools'],
    apply(ctx) {
      ctx.tools.register(makeToolDef('plugin_has_visible_tool', 'ok'))
      checked = {
        botVisible: ctx.tools.has('plugin_has_visible_tool', bot1),
        nativeVisible: ctx.tools.has('plugin_has_visible_tool', nativeAgent),
        absent: ctx.tools.has('plugin_has_absent_tool', bot1),
      }
    },
  })
  await handle.await()
  assert.deepEqual(checked, { botVisible: true, nativeVisible: false, absent: false })
  await handle.dispose()
})
