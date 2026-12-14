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

test('allow only workspace operations from the parent registry, never inherited profile tools', () => {
  const denied = ['web_search', 'web_fetch', 'skill', 'schedule_create', 'job_list', 'terminal_send', 'cua_run_code', 'session_search', 'plugin_manager', 'private_mcp']
  const seen = []
  const agent = { ctx: { tools: { restrict: rule => seen.push(rule) } } }
  const entries = [...denied, 'read', 'edit'].map(name => ({ name }))
  restrictBotTools(agent, entries, false)
  restrictBotTools(agent, entries, true)
  restrictBotTools(agent, undefined, false)
  assert.deepEqual(seen, [{ allow: ['read', 'edit'] }, { allow: [] }, { allow: [] }])
  const held = { added: new Set(), isolated: true }
  for (const name of denied) assert.equal(botToolAllowed(rt, held, 'job', name), false)
  held.added.add('web_search')
  assert.equal(botToolAllowed(rt, held, 'job', 'web_search'), true)
  held.added.delete('web_search')
  assert.equal(botToolAllowed(rt, held, 'job', 'web_search'), false)
  assert.equal(botToolAllowed(rt, undefined, 'job', 'read'), false)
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

test('private skills never publish to native sessions and respect capability ownership', async () => {
  const runtime = { ...rt, ctx: {}, teamTools: [], botCapabilitySkills: id => id === 'job' ? [{ name: 'extra', content: 'private' }] : [] }
  installBotSkills(runtime)
  runtime.addBotSkillProvider(() => ({ list: () => [{ name: 'manual' }], get: () => ({ content: 'manual' }) }))
  const [skill] = runtime.teamTools
  assert.deepEqual(await runtime.listBotSkills('native'), [])
  await assert.rejects(skill.execute({ name: 'manual' }, exec('native')), /not available/)
  await assert.rejects(skill.execute({ name: 'extra' }, exec('bot')), /not available/)
  assert.equal(await skill.execute({ name: 'extra' }, exec('job')), 'private')
  assert.equal(await skill.execute({ name: 'manual' }, exec('bot')), 'manual')
})
