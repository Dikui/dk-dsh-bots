import assert from 'node:assert/strict'
import test from 'node:test'
import { botToolAllowed, restrictBotTools } from '../src/host/bot-tool-policy.js'
import { installBotSkills } from '../src/host/bot-skills.js'

const exec = id => ({ agent: { id, session: { id } }, signal: new AbortController().signal })
const grant = (name) => ({ id: `dsh:tool:${name}`, kind: 'tool', identity: 'a'.repeat(64) })
const grants = ['web_search', 'web_fetch', 'read', 'edit', 'plugin_manager', 'cua_run_code', 'document_render', 'private_mcp'].map(grant)
const rt = {
  isBotSession: id => ['bot', 'job'].includes(id),
  selfOf: id => id === 'job' ? 'bot' : id,
  botOf: id => id === 'bot' ? { model: 'custom/chat', dshAccess: { mode: 'restrict', selected: grants.map(g => g.id) }, grantRecords: grants } : undefined,
  grantIdentity: id => grants.find(g => g.id === id)?.identity,
}

test('allow dsh-core workspace operations including web_search and web_fetch from parent registry while isolating relay and optional/denied tools', () => {
  const alwaysDenied = ['schedule_create', 'job_list', 'session_search', 'im_send', 'subagent', 'terminal_open', 'terminal_send']
  const optionalGlobal = ['plugin_manager', 'cua_run_code', 'document_render', 'private_mcp']
  const seen = []
  const agent = { ctx: { tools: { restrict: rule => seen.push(rule) } } }
  const entries = [...alwaysDenied, ...optionalGlobal, 'skill', 'web_search', 'web_fetch', 'read', 'edit'].map(name => ({ name }))
  restrictBotTools(agent, entries, false, { rt, sessionId: 'bot' })
  restrictBotTools(agent, entries, true, { rt, sessionId: 'bot' })
  restrictBotTools(agent, entries, false, { rt, sessionId: 'job' })
  assert.deepEqual(seen, [{ allow: ['plugin_manager', 'cua_run_code', 'document_render', 'private_mcp', 'web_search', 'web_fetch', 'read', 'edit'] }, { allow: [] }, { allow: ['plugin_manager', 'cua_run_code', 'document_render', 'private_mcp', 'web_search', 'web_fetch', 'read', 'edit'] }])
  const held = { added: new Set(), isolated: true }
  for (const name of alwaysDenied) assert.equal(botToolAllowed(rt, held, 'job', name), false)
  for (const name of optionalGlobal) assert.equal(botToolAllowed(rt, held, 'job', name), true)
  assert.equal(botToolAllowed(rt, held, 'job', 'web_search'), true)
  assert.equal(botToolAllowed(rt, held, 'job', 'web_fetch'), true)
  assert.equal(botToolAllowed(rt, held, 'job', 'skill'), false)
  const restrictedRt = {
    ...rt,
    botOf: id => (id === 'bot' ? { model: 'custom/chat', dshAccess: { mode: 'restrict' } } : undefined),
  }
  assert.equal(botToolAllowed(restrictedRt, held, 'job', 'private_mcp'), false)
  assert.equal(botToolAllowed(restrictedRt, held, 'job', 'document_render'), false)
  assert.equal(botToolAllowed(restrictedRt, held, 'job', 'plugin_manager'), false)
  const deniedPluginRt = {
    ...rt,
    botOf: id => (id === 'bot' ? { model: 'custom/chat', dshAccess: { deny: ['plugin_manager'] } } : undefined),
  }
  assert.equal(botToolAllowed(deniedPluginRt, held, 'job', 'plugin_manager'), false)
  held.added.add('private_mcp')
  assert.equal(botToolAllowed(restrictedRt, held, 'job', 'private_mcp'), false)
  held.added.delete('private_mcp')
  assert.equal(botToolAllowed(restrictedRt, held, 'job', 'private_mcp'), false)
  assert.equal(botToolAllowed(rt, undefined, 'job', 'read'), false)
  const seenUndefined = []
  restrictBotTools({ ctx: { tools: { restrict: rule => seenUndefined.push(rule) } } }, undefined, false, { rt, sessionId: 'job' })
  assert.deepEqual(seenUndefined, [{ allow: [] }])

  const deniedWebRt = {
    ...rt,
    botOf: id => (id === 'bot' ? { model: 'custom/chat', dshAccess: { deny: ['web_search'], skills: false, mode: 'restrict', selected: grants.map(g => g.id) }, grantRecords: grants } : undefined),
  }
  const seenDenied = []
  const deniedAgent = { ctx: { tools: { restrict: rule => seenDenied.push(rule) } } }
  restrictBotTools(deniedAgent, entries, false, { rt: deniedWebRt, sessionId: 'job' })
  assert.deepEqual(seenDenied, [{ allow: ['plugin_manager', 'cua_run_code', 'document_render', 'private_mcp', 'web_fetch', 'read', 'edit'] }])
  assert.equal(botToolAllowed(deniedWebRt, held, 'job', 'web_search'), false)
  assert.equal(botToolAllowed(deniedWebRt, held, 'job', 'web_fetch'), true)
  assert.equal(botToolAllowed(deniedWebRt, held, 'job', 'skill'), false)
  const restrictDeniedRt = {
    ...rt,
    botOf: id => (id === 'bot' ? { model: 'custom/chat', dshAccess: { mode: 'restrict', deny: ['web_search'], skills: false, selected: grants.map(g => g.id) }, grantRecords: grants } : undefined),
  }
  const seenRestrict = []
  restrictBotTools({ ctx: { tools: { restrict: rule => seenRestrict.push(rule) } } }, entries, false, { rt: restrictDeniedRt, sessionId: 'job' })
  assert.deepEqual(seenRestrict, [{ allow: ['plugin_manager', 'cua_run_code', 'document_render', 'private_mcp', 'web_fetch', 'read', 'edit'] }])
})

test('private skills never publish to native sessions, respect capabilities, and honor dshAccess.skills: false', async () => {
  const bots = {
    bot: { model: 'custom/chat', dshAccess: { skills: true, selected: ['dsh:tool:skill'] } },
    muted: { model: 'custom/chat', dshAccess: { skills: false, selected: ['dsh:tool:skill'] } },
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
  const skillMember = { kind: 'skill', capability: 'cap-a', name: 'extra', description: 'extra skill', content: 'private' }
  runtime.botCapabilitySkillMember = (id, name) => id === 'job' && name === 'extra' ? skillMember : undefined
  runtime.grantIdentity = id => id === 'dsh:tool:skill' ? 'b'.repeat(64) : undefined
  for (const bot of Object.values(bots)) bot.grantRecords = [{ id: 'dsh:tool:skill', kind: 'tool', identity: 'b'.repeat(64) }]
  runtime.state = { capabilities: { items: {} }, bots: bots }
  runtime.extensionMembersOf = id => id === 'bot' ? [{ ...skillMember, capability: 'cap-a' }] : []
  const { extensionGrantCandidates, applyExtensionGrantDecision } = await import('../src/host/extension-grants.js')
  const pending = extensionGrantCandidates(runtime, 'bot').pending
  bots.bot.extensionGrants = applyExtensionGrantDecision(runtime, 'bot', { approve: pending })
  installBotSkills(runtime)
  runtime.addBotSkillProvider(() => ({ list: () => [{ name: 'manual', description: 'manual skill' }], get: () => ({ content: 'manual' }) }))
  const [skill] = runtime.teamTools
  const section = sections.get('bot-skills')
  assert.deepEqual(await runtime.listBotSkills('native'), [])
  await assert.rejects(skill.execute({ name: 'manual' }, exec('native')), /not available/)
  assert.equal(await skill.execute({ name: 'manual' }, exec('bot')), 'manual')
  await assert.rejects(skill.execute({ name: 'extra' }, exec('bot')), /not available/)
  assert.equal(await skill.execute({ name: 'extra' }, exec('job')), 'private')

  assert.deepEqual(await runtime.listBotSkills('muted'), [])
  assert.equal(section.text({ agent: { id: 'muted', session: { id: 'muted' } } }), '')
  await assert.rejects(skill.execute({ name: 'manual' }, exec('muted')), /not available|dshAccess/)
})
