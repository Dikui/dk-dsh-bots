import assert from 'node:assert/strict'
import test from 'node:test'
import { botToolAllowed, restrictBotTools } from '../src/host/bot-tool-policy.js'
import { installBotSkills } from '../src/host/bot-skills.js'

const exec = id => ({ agent: { id, session: { id } }, signal: new AbortController().signal })
const rt = {
  isBotSession: id => ['bot', 'job'].includes(id),
  selfOf: id => id === 'job' ? 'bot' : id,
  botOf: id => id === 'bot' ? { model: 'custom/chat' } : undefined,
}

test('allow dsh-core workspace operations including web_search and web_fetch from parent registry while isolating relay and optional/denied tools', () => {
  const alwaysDenied = ['schedule_create', 'job_list', 'session_search', 'im_send', 'subagent']
  const optionalGlobal = ['plugin_manager', 'cua_run_code', 'terminal_send', 'private_mcp']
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
  const legacyPrivateRt = {
    ...rt,
    botOf: id => (id === 'bot' ? { model: 'custom/chat', private: true } : undefined),
  }
  assert.equal(botToolAllowed(legacyPrivateRt, held, 'job', 'private_mcp'), true)
  assert.equal(botToolAllowed(legacyPrivateRt, held, 'job', 'terminal_send'), true)
  const restrictedRt = {
    ...rt,
    botOf: id => (id === 'bot' ? { model: 'custom/chat', dshAccess: { mode: 'restrict' } } : undefined),
  }
  assert.equal(botToolAllowed(restrictedRt, held, 'job', 'private_mcp'), false)
  assert.equal(botToolAllowed(restrictedRt, held, 'job', 'terminal_send'), false)
  assert.equal(botToolAllowed(restrictedRt, held, 'job', 'plugin_manager'), false)
  const deniedPluginRt = {
    ...rt,
    botOf: id => (id === 'bot' ? { model: 'custom/chat', dshAccess: { deny: ['plugin_manager'] } } : undefined),
  }
  assert.equal(botToolAllowed(deniedPluginRt, held, 'job', 'plugin_manager'), false)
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
  assert.deepEqual(seenDenied, [{ allow: ['plugin_manager', 'cua_run_code', 'terminal_send', 'private_mcp', 'web_fetch', 'read', 'edit'] }])
  assert.equal(botToolAllowed(deniedWebRt, held, 'job', 'web_search'), false)
  assert.equal(botToolAllowed(deniedWebRt, held, 'job', 'web_fetch'), true)
  assert.equal(botToolAllowed(deniedWebRt, held, 'job', 'skill'), false)
  const restrictDeniedRt = {
    ...rt,
    botOf: id => (id === 'bot' ? { model: 'custom/chat', dshAccess: { mode: 'restrict', deny: ['web_search'], skills: false } } : undefined),
  }
  const seenRestrict = []
  restrictBotTools({ ctx: { tools: { restrict: rule => seenRestrict.push(rule) } } }, entries, false, { rt: restrictDeniedRt, sessionId: 'job' })
  assert.deepEqual(seenRestrict, [{ allow: ['web_fetch', 'read', 'edit'] }])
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
