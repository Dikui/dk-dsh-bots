import assert from 'node:assert/strict'
import test from 'node:test'
import { botToolAllowed, restrictBotTools } from '../src/host/bot-tool-policy.js'
import { botWebTools } from '../src/host/bot-web.js'
import { installBotSkills } from '../src/host/bot-skills.js'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'

const exec = id => ({ agent: { id, session: { id } }, signal: new AbortController().signal })
const rt = {
  isBotSession: id => ['bot', 'job'].includes(id),
  selfOf: id => id === 'job' ? 'bot' : id,
  botOf: id => id === 'bot' ? { model: 'custom/chat' } : undefined,
}

test('allow dsh-core workspace operations including web_search and web_fetch from parent registry while isolating relay and optional/denied tools', () => {
  const alwaysDenied = ['schedule_create', 'job_list', 'cua_run_code', 'session_search', 'plugin_manager', 'im_send', 'subagent']
  const optionalGlobal = ['terminal_send', 'private_mcp']
  const seen = []
  const agent = { ctx: { tools: { restrict: rule => seen.push(rule) } } }
  const entries = [...alwaysDenied, ...optionalGlobal, 'skill', 'web_search', 'web_fetch', 'read', 'edit'].map(name => ({ name }))
  restrictBotTools(agent, entries, false)
  restrictBotTools(agent, entries, true)
  restrictBotTools(agent, undefined, false)
  assert.deepEqual(seen, [{ allow: ['web_search', 'web_fetch', 'read', 'edit'] }, { allow: [] }, { allow: [] }])
  const held = { added: new Set(), isolated: true }
  for (const name of alwaysDenied) assert.equal(botToolAllowed(rt, held, 'job', name), false)
  for (const name of optionalGlobal) assert.equal(botToolAllowed(rt, held, 'job', name), true)
  assert.equal(botToolAllowed(rt, held, 'job', 'web_search'), true)
  assert.equal(botToolAllowed(rt, held, 'job', 'web_fetch'), true)
  assert.equal(botToolAllowed(rt, held, 'job', 'skill'), true)
  const restrictedRt = {
    ...rt,
    botOf: id => (id === 'bot' ? { model: 'custom/chat', private: true } : undefined),
  }
  assert.equal(botToolAllowed(restrictedRt, held, 'job', 'private_mcp'), false)
  assert.equal(botToolAllowed(restrictedRt, held, 'job', 'terminal_send'), false)
  held.added.add('private_mcp')
  assert.equal(botToolAllowed(restrictedRt, held, 'job', 'private_mcp'), true)
  held.added.delete('private_mcp')
  assert.equal(botToolAllowed(restrictedRt, held, 'job', 'private_mcp'), false)
  assert.equal(botToolAllowed(rt, undefined, 'job', 'read'), false)

  const deniedWebRt = {
    ...rt,
    botOf: id => (id === 'bot' ? { model: 'custom/chat', dshAccess: { deny: ['web_search'], skills: false } } : undefined),
  }
  const seenDenied = []
  const deniedAgent = { ctx: { tools: { restrict: rule => seenDenied.push(rule) } } }
  restrictBotTools(deniedAgent, entries, false, { rt: deniedWebRt, sessionId: 'job' })
  assert.deepEqual(seenDenied, [{ allow: ['terminal_send', 'private_mcp', 'web_fetch', 'read', 'edit'] }])
  assert.equal(botToolAllowed(deniedWebRt, held, 'job', 'web_search'), false)
  assert.equal(botToolAllowed(deniedWebRt, held, 'job', 'web_fetch'), true)
  assert.equal(botToolAllowed(deniedWebRt, held, 'job', 'skill'), false)
  const privDeniedRt = {
    ...rt,
    botOf: id => (id === 'bot' ? { model: 'custom/chat', private: true, dshAccess: { deny: ['web_search'], skills: false } } : undefined),
  }
  const seenPriv = []
  restrictBotTools({ ctx: { tools: { restrict: rule => seenPriv.push(rule) } } }, entries, false, { rt: privDeniedRt, sessionId: 'job' })
  assert.deepEqual(seenPriv, [{ allow: ['web_fetch', 'read', 'edit'] }])
})

test('private web tools route a background task only via the Bot model; native calls rejected', async () => {
  const services = {
    llm: { listConfigurableProviders: () => [{ provider: 'custom', settingsNs: 'bots', settingsPath: ['providers', 'custom'] }] },
    settings: { describe: () => [{ ns: 'bots', value: { providers: { custom: { baseURL: 'https://bot.example/', apiKeyEnv: 'bot-ref' } } } }] },
    credentials: { resolve: async key => ({ value: key === 'bot-ref' ? 'bot-key' : null }) },
  }
  const provider = { fetch: async ({ url }) => ({ url, statusCode: 200, body: { kind: 'text', content: 'page' }, truncated: false }) }
  const [fetch, search] = botWebTools({ ...rt, botModelServices: services }, provider, deps => ({
    async search({ query }) {
      const route = deps.route()
      assert.equal(route.baseURL, 'https://bot.example/')
      assert.equal(await deps.resolveKey(route.apiKeyEnv), 'bot-key')
      return { content: query, sources: [{ url: 'https://example.org/', secret: 'hidden' }] }
    },
  }))
  for (const [tool, input] of [[fetch, { url: 'https://example.org/' }], [search, { queries: ['one', 'two'] }]]) {
    await assert.rejects(tool.execute(input, exec('native')), /Bot session/)
    const output = await tool.execute(input, exec('job'))
    assert.deepEqual(validateJsonSchemaValue(tool.output.schema, output), [])
    assert.ok(tool.output.render(input, output)[0].text.length)
    assert.ok(!JSON.stringify(output).includes('hidden'))
  }
})

test('botWebTools delegates to ctx.web without exposing host credentials', async () => {
  let hostCredReads = 0
  const calls = { fetch: [], search: [] }
  const webSvc = {
    searchReady: () => true,
    async fetch(req) {
      calls.fetch.push(req)
      return {
        url: req.url,
        statusCode: 200,
        body: { kind: 'text', content: 'from ctx.web' },
        truncated: false,
        internalSecret: 'never-leak',
      }
    },
    async search(req) {
      calls.search.push(req)
      return {
        content: `ans:${req.query}`,
        sources: [{ url: 'https://dsh.example/', title: 'DSH', internalHostKey: 'secret-token' }],
        truncated: false,
      }
    },
  }
  const services = {
    decodeSelection: ({ provider, model }) => ({ provider: provider === 'dk-bots:deepseek' ? 'deepseek' : provider, model }),
  }
  const runtime = {
    ...rt,
    ctx: {
      web: webSvc,
      credentials: { resolve: async () => { hostCredReads += 1; return { value: 'raw-host-key' } } },
    },
    botModelServices: services,
  }
  const [fetchTool, searchTool] = botWebTools(runtime)

  await assert.rejects(fetchTool.execute({ url: 'https://example.org/' }, exec('native')), /Bot session/)
  await assert.rejects(searchTool.execute({ queries: ['alpha'] }, exec('native')), /Bot session/)

  const fetched = await fetchTool.execute({ url: 'https://example.org/doc' }, exec('job'))
  assert.deepEqual(calls.fetch, [{ url: 'https://example.org/doc' }])
  assert.equal(fetched.body.content, 'from ctx.web')
  assert.ok(!JSON.stringify(fetched).includes('never-leak'))

  const searched = await searchTool.execute({ queries: ['alpha'] }, exec('job'))
  assert.equal(calls.search.length, 1)
  assert.equal(calls.search[0].query, 'alpha')
  assert.equal(calls.search[0].maxResults, 10)
  assert.equal(calls.search[0].llmProvider, 'custom')
  assert.equal(searched.content, 'ans:alpha')
  assert.ok(!JSON.stringify(searched).includes('secret-token'))
  assert.equal(hostCredReads, 0)
})

test('private skills never publish to native sessions, respect capabilities, and honor dshAccess.skills: false', async () => {
  const bots = {
    bot: { model: 'custom/chat', dshAccess: { skills: true } },
    muted: { model: 'custom/chat', dshAccess: { skills: false } },
  }
  const sections = new Map()
  const runtime = {
    isBotSession: id => ['bot', 'job', 'muted'].includes(id),
    selfOf: id => (id === 'job' ? 'bot' : id),
    botOf: id => bots[id],
    ctx: { systemPrompt: { section: sec => sections.set(sec.name, sec) } },
    teamTools: [],
    botCapabilitySkills: id => id === 'job' ? [{ name: 'extra', description: 'extra skill', content: 'private' }] : [],
  }
  installBotSkills(runtime)
  runtime.addBotSkillProvider(() => ({ list: () => [{ name: 'manual', description: 'manual skill' }], get: () => ({ content: 'manual' }) }))
  const [skill] = runtime.teamTools
  const section = sections.get('bot-skills')
  assert.deepEqual(await runtime.listBotSkills('native'), [])
  await assert.rejects(skill.execute({ name: 'manual' }, exec('native')), /not available/)
  await assert.rejects(skill.execute({ name: 'extra' }, exec('bot')), /not available/)
  assert.equal(await skill.execute({ name: 'extra' }, exec('job')), 'private')
  assert.equal(await skill.execute({ name: 'manual' }, exec('bot')), 'manual')
  assert.match(section.text({ agent: { id: 'bot', session: { id: 'bot' } } }), /- manual:/)

  assert.deepEqual(await runtime.listBotSkills('muted'), [])
  assert.equal(section.text({ agent: { id: 'muted', session: { id: 'muted' } } }), '')
  await assert.rejects(skill.execute({ name: 'manual' }, exec('muted')), /dshAccess/)
})
