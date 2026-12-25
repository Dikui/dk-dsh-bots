import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_NEW_BOT_DSH_ACCESS,
  allowedInheritedTools,
  evaluatePromptSection,
  evaluateTool,
  hasExplicitDshSelection,
  isAllowlistIsolation,
  isDshItemSelected,
  matchesDshSelection,
  matchesDshDeny,
  normalizeDshAccess,
  selectedMcpToolNamesOf,
  selectedSkillNamesOf,
  selectedToolNamesOf,
  teamDisabledSkillsOf,
  teamDisabledToolsOf,
  teamDisabledMcpServersOf,
  validateDshAccessInput,
} from '../src/host/bot-access-policy.js'
import { installBotSkills } from '../src/host/bot-skills.js'
import { EXTENSION_GRANTS_VERSION, extensionSourceDigest } from '../src/host/extension-grants.js'
import { grantIdentity } from '../src/host/grant-records.js'

const SEL_SOURCES = {
  tool: name => (['document_render', 'plugin_manager'].includes(name) ? [{ pluginId: 'test-sel', version: '1.0.0', tool: name }] : undefined),
  skill: name => (name === 'alpha' ? [{ pluginId: 'test-skill', version: '1.0.0', path: '/skills/alpha' }] : undefined),
  mcp: server => (server === 'docs' ? [{ server: 'docs', version: '1.0.0', fingerprint: 'docs-fp' }] : undefined),
}

function makeRt(bots, { disabledTools = [], disabledSkills = [], disabledMcpServers = [] } = {}) {
  const chatOwners = new Map(Object.values(bots).map(bot => [bot.sessionId, bot.id]))
  const taskOwners = new Map()
  const rt = {
    toolSources: SEL_SOURCES.tool,
    skillSources: SEL_SOURCES.skill,
    mcpSources: SEL_SOURCES.mcp,
    state: {
      bots: Object.fromEntries(Object.values(bots).map(bot => [bot.id, bot])),
      rooms: {},
      mainBotIds: [],
      capabilities: { disabledTools, disabledSkills, disabledMcpServers },
    },
    chatOwners,
    taskOwners,
    groupOwners: new Map(),
    roomOwners: new Map(),
    pastOwners: new Map(),
    botOf: id => bots[id],
    isBotSession: id => chatOwners.has(id) || taskOwners.has(id),
    selfOf: id => chatOwners.get(id),
    isMain: () => false,
    chatOf: id => bots[id]?.sessionId,
    teamTools: [
      { name: 'ask_user' },
      { name: 'delegate_work' },
      { name: 'skill' },
      { name: 'prepare_ds_bot_issue' },
    ],
    localAgentTools: [],
    computerStatus: () => ({ state: 'none' }),
    hasBotComputerTool: () => false,
    hasBotCapabilityTool: (sessionId, name) => rt.botCapabilitySkills?.(sessionId)?.some(skill => name === `cap:${skill.name}`) === true,
    connectorOffFor: () => [],
    pluginDeniedRules: () => ({ prefixes: [], exact: [], scopedDenied: new Set(), protectedTools: new Set() }),
    isPluginToolBlockedForBot: () => false,
    contextRuntime: { isLocal: () => false },
    isBridgedPluginPromptSection: () => false,
  }
  for (const bot of Object.values(rt.state.bots)) {
    const sel = bot?.dshAccess?.selected
    if (Array.isArray(sel) && sel.length > 0) {
      bot.grantRecords = sel.map(id => ({ id, kind: id.split(':')[1], identity: grantIdentity(rt, id) })).filter(r => r.identity)
    }
  }
  return rt
}

const legacyBot = {
  id: 'legacy',
  sessionId: 'legacy-s',
  name: 'Legacy',
  model: 'custom/chat',
  dshAccess: { mode: 'inherit', skills: true, deny: [], allow: ['*', 'mcp__extra_*'] },
}
const emptyBot = {
  id: 'empty',
  sessionId: 'empty-s',
  name: 'Empty',
  model: 'custom/chat',
  dshAccess: { mode: 'restrict', skills: true, deny: [], allow: ['*'], selected: [] },
}
const selectedBot = {
  id: 'selected',
  sessionId: 'selected-s',
  name: 'Selected',
  model: 'custom/chat',
  dshAccess: {
    mode: 'restrict',
    skills: true,
    deny: [],
    allow: ['*'],
    selected: ['dsh:tool:document_render', 'dsh:skill:alpha', 'dsh:mcp:docs:mcp__docs__search'],
  },
}
const deniedSelectedBot = {
  id: 'denied',
  sessionId: 'denied-s',
  name: 'Denied',
  model: 'custom/chat',
  dshAccess: {
    mode: 'restrict',
    skills: true,
    deny: ['document_render'],
    allow: [],
    selected: ['dsh:tool:document_render'],
  },
}
const ownBot = {
  id: 'own',
  sessionId: 'own-s',
  name: 'Own',
  model: 'custom/chat',
  dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] },
}

test('normalize/validate: selected is explicit, legacy Bots stay four-field, invalid ids are rejected', () => {
  assert.deepEqual(normalizeDshAccess(legacyBot.dshAccess), { mode: 'inherit', skills: true, deny: [], allow: ['*', 'mcp__extra_*'] })
  assert.equal('selected' in normalizeDshAccess(legacyBot.dshAccess), false)
  assert.equal(hasExplicitDshSelection(legacyBot.dshAccess), false)
  assert.equal(hasExplicitDshSelection(selectedBot.dshAccess), true)

  const normalized = validateDshAccessInput({
    mode: 'restrict',
    skills: false,
    deny: ['x'],
    allow: ['*'],
    selected: [
      ' dsh:tool:document_render ',
      'dsh:tool:document_render',
      'dsh:skill:alpha',
      'dsh:mcp:docs:mcp__docs__search',
      'dsh:mcp:docs:mcp__docs__fetch',
    ],
  })
  assert.deepEqual(normalized.selected, [
    'dsh:tool:document_render',
    'dsh:skill:alpha',
    'dsh:mcp:docs:mcp__docs__search',
    'dsh:mcp:docs:mcp__docs__fetch',
  ])
  assert.deepEqual(selectedToolNamesOf(normalized), new Set(['document_render']))
  assert.deepEqual(selectedSkillNamesOf(normalized), new Set(['alpha']))
  assert.deepEqual(selectedMcpToolNamesOf(normalized), new Set(['mcp__docs__search', 'mcp__docs__fetch']))
  assert.equal(isDshItemSelected(normalized, 'dsh:tool:document_render'), true)
  assert.equal(isDshItemSelected(normalized, 'dsh:tool:bash'), false)
  assert.equal(isDshItemSelected(normalized, 'dsh:skill:alpha'), true)
  assert.equal(isDshItemSelected(normalized, 'dsh:skill:beta'), false)
  assert.equal(isDshItemSelected(normalized, 'dsh:mcp:docs'), true)
  assert.equal(isDshItemSelected(normalized, 'dsh:mcp:other'), false)
  assert.equal(isDshItemSelected(normalized, 'dsh:plugin:foo'), false)

  for (const bad of [
    { selected: 'dsh:tool:x' },
    { selected: [42] },
    { selected: ['document_render'] },
    { selected: ['dsh:tool:'] },
    { selected: ['dsh:tool:has space'] },
    { selected: ['dsh:skill:'] },
    { selected: ['dsh:mcp:'] },
    { selected: ['dsh:mcp:docs:mcp__other__search'] },
    { selected: ['dsh:mcp:docs:mcp__docs__'] },
    { selected: ['dsh:plugin:foo'] },
    { extra: true },
  ]) {
    assert.throws(() => validateDshAccessInput(bad), /dshAccess|Unsupported/, JSON.stringify(bad))
  }
  assert.deepEqual(DEFAULT_NEW_BOT_DSH_ACCESS, { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] })
})

test('normalize with a live runtime snapshots only currently registered MCP tools; snapshots are stable', () => {
  const docsTools = new Map([['docs', ['mcp__docs__search', 'mcp__docs__fetch']]])
  const rt = { ctx: { tools: { getAll: () => docsTools.get('docs').map(name => ({ name })) } } }
  const bare = validateDshAccessInput({ selected: ['dsh:mcp:docs'] }, { rt })
  assert.deepEqual(bare.selected, ['dsh:mcp:docs:mcp__docs__search', 'dsh:mcp:docs:mcp__docs__fetch'])
  // Saving an already snapshotted list again never grants tools added later.
  docsTools.get('docs').push('mcp__docs__new_tool')
  assert.deepEqual(validateDshAccessInput(bare, { rt }).selected, bare.selected)
  // Unknown server at save time grants nothing (no shorthand is persisted).
  assert.deepEqual(validateDshAccessInput({ selected: ['dsh:mcp:missing'] }, { rt }).selected, [])
  // Pure validation without a runtime keeps the shorthand, which grants nothing.
  assert.deepEqual(normalizeDshAccess({ selected: ['dsh:mcp:docs'] }).selected, ['dsh:mcp:docs'])
  assert.equal(matchesDshSelection('mcp__docs__search', normalizeDshAccess({ selected: ['dsh:mcp:docs'] })), false)
})

test('matchesDshSelection: selected grants host optionals, legacy allow never adds grants in explicit mode', () => {
  const rt = makeRt({ legacy: legacyBot, empty: emptyBot, selected: selectedBot, denied: deniedSelectedBot })
  // Under v0.0.78 every Bot uses explicit allowlist isolation; legacy inherit/allow never grants host optionals.
  assert.equal(matchesDshSelection('document_render', legacyBot.dshAccess), false)
  assert.equal(evaluateTool(rt, 'legacy-s', 'document_render').allow, false)
  assert.equal(evaluateTool(rt, 'legacy-s', 'mcp__extra_foo').allow, false)
  assert.equal(evaluateTool(rt, 'legacy-s', 'plugin_manager').allow, false)

  // New/explicit Bot: selected is the sole grant source; allow:['*'] is inert.
  assert.equal(evaluateTool(rt, 'empty-s', 'document_render').allow, false)
  assert.equal(evaluateTool(rt, 'empty-s', 'plugin_manager').allow, false)
  assert.equal(matchesDshSelection('document_render', emptyBot.dshAccess), false)
  assert.equal(matchesDshSelection('document_render', selectedBot.dshAccess), true)
  assert.equal(matchesDshSelection('plugin_manager', selectedBot.dshAccess), false)
  assert.equal(matchesDshSelection('skill', selectedBot.dshAccess), true)
  assert.equal(matchesDshSelection('skill', emptyBot.dshAccess), false)
  assert.equal(matchesDshSelection('mcp__docs__search', selectedBot.dshAccess), true)
  assert.equal(matchesDshSelection('mcp__docs__new_tool', selectedBot.dshAccess), false)
  assert.equal(matchesDshSelection('mcp__extra_foo', selectedBot.dshAccess), false)

  const held = { isolated: true, added: new Set() }
  assert.equal(evaluateTool(rt, 'selected-s', 'document_render', { held }).allow, true)
  assert.equal(evaluateTool(rt, 'selected-s', 'plugin_manager', { held }).allow, false)
  assert.equal(evaluateTool(rt, 'selected-s', 'mcp__docs__search', { held }).allow, true)
  assert.equal(evaluateTool(rt, 'selected-s', 'mcp__docs__new_tool', { held }).allow, false)
  assert.equal(evaluateTool(rt, 'selected-s', 'skill', { held }).allow, true)
  assert.equal(evaluateTool(rt, 'empty-s', 'skill', { held }).allow, false)

  // Workspace tools are revocable and require explicit selection; hard conflicts and explicit deny keep precedence.
  assert.equal(evaluateTool(rt, 'selected-s', 'read', { held }).allow, false)
  assert.equal(evaluateTool(rt, 'empty-s', 'bash').allow, false)
  assert.equal(evaluateTool(rt, 'empty-s', 'present').allow, false)
  assert.equal(evaluateTool(rt, 'denied-s', 'document_render').allow, false)
  assert.equal(evaluateTool(rt, 'denied-s', 'document_render', { held }).allow, false)
  assert.equal(evaluateTool(rt, 'selected-s', 'subagent').allow, false)
  assert.equal(evaluateTool(rt, 'selected-s', 'ask_user').allow, true)
  assert.equal(evaluateTool(rt, 'selected-s', 'ask_user_question').allow, false)

  // Explicit selection with skills:false never grants the skill tool.
  const noSkills = { ...selectedBot, id: 'noskills', sessionId: 'noskills-s', dshAccess: { ...selectedBot.dshAccess, skills: false } }
  const rt2 = makeRt({ noskills: noSkills })
  assert.equal(evaluateTool(rt2, 'noskills-s', 'skill').allow, false)
  assert.equal(matchesDshSelection('skill', noSkills.dshAccess), false)
  assert.equal(evaluateTool(rt2, 'noskills-s', 'document_render').allow, true)
})

test('isAllowlistIsolation treats explicit selection as isolation even with legacy mode inherit', () => {
  const converted = { ...legacyBot, id: 'converted', sessionId: 'converted-s', dshAccess: { mode: 'inherit', skills: true, deny: [], allow: ['*'], selected: ['dsh:tool:document_render'] } }
  const rt = makeRt({ converted, legacy: legacyBot, empty: emptyBot })
  assert.equal(isAllowlistIsolation(rt, 'converted-s'), true)
  assert.equal(isAllowlistIsolation(rt, 'legacy-s'), true)
  assert.equal(isAllowlistIsolation(rt, 'empty-s'), true)
  assert.equal(evaluateTool(rt, 'converted-s', 'document_render').allow, true)
  assert.equal(evaluateTool(rt, 'converted-s', 'plugin_manager').allow, false)
  assert.equal(evaluateTool(rt, 'converted-s', 'mcp__extra_foo').allow, false)
})

test('team disabledTools/disabledSkills take precedence but never remove required, owned, governance, or hard-conflict blocks', () => {
  const rt = makeRt({ legacy: legacyBot, selected: selectedBot, empty: emptyBot }, {
    disabledTools: ['document_render', 'read', 'present', 'subagent', 'skill'],
    disabledSkills: ['beta'],
  })
  assert.deepEqual(teamDisabledToolsOf(rt), new Set(['document_render', 'read', 'present', 'subagent', 'skill']))
  assert.deepEqual(teamDisabledSkillsOf(rt), new Set(['beta']))
  // Host optional tool disabled by team, even when selected or inherited.
  assert.equal(evaluateTool(rt, 'selected-s', 'document_render').allow, false)
  assert.equal(evaluateTool(rt, 'legacy-s', 'document_render').allow, false)
  // Required workspace tool unaffected -> under v0.0.78 workspace tools are revocable via team disabledTools.
  assert.equal(evaluateTool(rt, 'selected-s', 'read').allow, false)
  assert.equal(evaluateTool(rt, 'selected-s', 'present').allow, false)
  // Owned/governance tools unaffected even if listed.
  assert.equal(evaluateTool(rt, 'selected-s', 'ask_user').allow, true)
  assert.equal(evaluateTool(rt, 'selected-s', 'prepare_ds_bot_issue').allow, true)
  // Hard conflicts remain conflicts.
  assert.equal(evaluateTool(rt, 'selected-s', 'subagent').allow, false)
  // Under v0.0.78 team disabledTools includes 'skill', disabling the skill tool directly.
  assert.equal(evaluateTool(rt, 'selected-s', 'skill').allow, false)

  const rtMissing = makeRt({ legacy: legacyBot })
  delete rtMissing.state.capabilities
  assert.deepEqual(teamDisabledToolsOf(rtMissing), new Set())
  assert.deepEqual(teamDisabledSkillsOf(rtMissing), new Set())
  assert.equal(evaluateTool(rtMissing, 'legacy-s', 'document_render').allow, false)
})

test('team disabledMcpServers denies every tool of the host server, including future tools, but not Bot-owned connectors', () => {
  const rt = makeRt({ legacy: legacyBot, selected: selectedBot }, { disabledMcpServers: ['docs'] })
  assert.deepEqual(teamDisabledMcpServersOf(rt), new Set(['docs']))
  // Existing snapshot tool and a tool registered later both match by server prefix.
  assert.equal(matchesDshDeny(rt, 'mcp__docs__search', selectedBot.dshAccess), true)
  assert.equal(matchesDshDeny(rt, 'mcp__docs__brand_new', legacyBot.dshAccess), true)
  assert.equal(evaluateTool(rt, 'selected-s', 'mcp__docs__search').allow, false)
  assert.equal(evaluateTool(rt, 'legacy-s', 'mcp__docs__brand_new').allow, false)
  // Other servers and Bot-owned/connector tools keep their own rules.
  assert.equal(matchesDshDeny(rt, 'mcp__other__search', legacyBot.dshAccess), false)
  assert.equal(matchesDshDeny(rt, 'mcp__docs__search', legacyBot.dshAccess, { isOwnedTool: true }), false)
  assert.equal(matchesDshDeny(rt, 'mcp__docs__search', legacyBot.dshAccess, { isBotConnector: true }), false)
  assert.equal(evaluateTool(rt, 'legacy-s', 'mcp__other__search').allow, false)
  // Prompt hints for the disabled server are filtered; other servers remain unselected under allowlist isolation.
  assert.equal(evaluatePromptSection(rt, 'selected-s', 'mcp:docs'), false)
  assert.equal(evaluatePromptSection(rt, 'selected-s', 'mcp:docs:tools'), false)
  assert.equal(evaluatePromptSection(rt, 'legacy-s', 'mcp:docs', { inheritStandardDshTools: true }), false)
  assert.equal(evaluatePromptSection(rt, 'legacy-s', 'mcp:other', { inheritStandardDshTools: true }), false)
  // Missing capabilities stays empty.
  const rtMissing = makeRt({ legacy: legacyBot })
  delete rtMissing.state.capabilities
  assert.deepEqual(teamDisabledMcpServersOf(rtMissing), new Set())
})

test('prompt sections: explicit selection hides unfiltered native skill listings, required/optional sections follow policy', () => {
  const rt = makeRt({ legacy: legacyBot, empty: emptyBot, selected: selectedBot }, { disabledTools: [], disabledSkills: [] })
  assert.equal(evaluatePromptSection(rt, 'selected-s', 'skills'), false)
  assert.equal(evaluatePromptSection(rt, 'selected-s', 'skill-catalog'), false)
  assert.equal(evaluatePromptSection(rt, 'selected-s', 'bot-skills'), true)
  assert.equal(evaluatePromptSection(rt, 'empty-s', 'bot-skills'), false)
  assert.equal(evaluatePromptSection(rt, 'selected-s', 'tool:document_render'), true)
  assert.equal(evaluatePromptSection(rt, 'selected-s', 'tool:plugin_manager'), false)
  assert.equal(evaluatePromptSection(rt, 'selected-s', 'tool:skill'), true)
  assert.equal(evaluatePromptSection(rt, 'empty-s', 'tool:skill'), false)
  assert.equal(evaluatePromptSection(rt, 'selected-s', 'mcp:docs'), true)
  assert.equal(evaluatePromptSection(rt, 'selected-s', 'mcp:other'), false)
  // Legacy Bot without explicit selection also hides unfiltered native skill listings.
  assert.equal(evaluatePromptSection(rt, 'legacy-s', 'skills'), false)
  assert.equal(evaluatePromptSection(rt, 'legacy-s', 'skill-catalog'), false)
  assert.equal(evaluatePromptSection(rt, 'legacy-s', 'tool:skill'), false)

  // Legacy inherit + team disabledSkills: raw native listings stay hidden and unselected tools stay excluded.
  const rtDisabled = makeRt({ legacy: legacyBot, empty: emptyBot }, { disabledTools: ['document_render'], disabledSkills: ['beta'] })
  assert.equal(evaluatePromptSection(rtDisabled, 'legacy-s', 'skills'), false)
  assert.equal(evaluatePromptSection(rtDisabled, 'legacy-s', 'skill-catalog'), false)
  assert.equal(evaluatePromptSection(rtDisabled, 'legacy-s', 'bot-skills'), false)
  assert.equal(evaluatePromptSection(rtDisabled, 'legacy-s', 'tool:skill'), false)
  assert.equal(isAllowlistIsolation(rtDisabled, 'legacy-s'), true)
  const inherited = allowedInheritedTools(
    [{ name: 'skill' }, { name: 'document_render' }, { name: 'plugin_manager' }, { name: 'read' }, { name: 'subagent' }],
    false,
    { rt: rtDisabled, sessionId: 'legacy-s' },
  )
  assert.deepEqual(inherited.sort(), [])
})

function makeSkillsService(inherited) {
  const own = new Map()
  const allProviders = () => new Map([...(inherited?.providers?.() ?? []), ...own])
  return {
    providers: () => [...allProviders().entries()],
    registerProvider(factory) {
      const provider = factory({ invalidate() {} })
      own.set(provider.name, provider)
      return () => own.delete(provider.name)
    },
    async list() {
      const out = []
      for (const [name, provider] of allProviders()) {
        const raw = await provider.list({})
        const items = Array.isArray(raw) ? raw : (raw?.candidates ?? [])
        for (const item of items) out.push({ ...item, provider: name, invocation: item.invocation ?? { modelInvocable: true, userInvocable: true } })
      }
      return out
    },
    async get(name) {
      for (const [providerName, provider] of allProviders()) {
        const raw = await provider.list({})
        const items = Array.isArray(raw) ? raw : (raw?.candidates ?? [])
        const cand = items.find(item => item.name === name)
        if (!cand) continue
        const loaded = await provider.get(cand, {})
        return loaded ? { ...cand, ...loaded, provider: providerName } : undefined
      }
      return undefined
    },
  }
}

function makeScopedAgent(rt, id) {
  const agent = { id, session: { id } }
  agent.ctx = {
    plugin(fiber) {
      const childSkills = makeSkillsService(rt.ctx.skills)
      const child = { skills: childSkills, get: name => (name === 'skills' ? childSkills : undefined), effect: fn => fn?.() }
      fiber.apply(child)
      return { await: async () => {}, dispose() {} }
    },
  }
  return agent
}

test('bot-skills gates host skills by selection/team disables while preserving Bot-layer provider and capability skills', async () => {
  const ownAlphaMember = { kind: 'skill', capability: 'alpha', name: 'alpha', description: 'own alpha skill', content: 'own-alpha', source: 'custom' }
  const ownWithGrant = {
    ...ownBot,
    extensionGrants: {
      version: EXTENSION_GRANTS_VERSION,
      members: {
        alpha: {
          key: 'alpha',
          kind: 'skill',
          capability: 'alpha',
          digest: extensionSourceDigest(ownAlphaMember),
          approvedAt: 1,
        },
      },
    },
  }
  const rt = makeRt({ legacy: legacyBot, empty: emptyBot, selected: selectedBot, own: ownWithGrant }, {
    disabledTools: ['document_render'],
    disabledSkills: ['beta'],
  })
  const sections = new Map()
  const globalSkills = makeSkillsService()
  globalSkills.registerProvider(() => ({
    name: 'host',
    list: () => [
      { name: 'alpha', description: 'alpha skill' },
      { name: 'beta', description: 'beta skill' },
      { name: 'gamma', description: 'gamma skill' },
    ],
    get: candidate => ({ content: `host-${candidate.name}` }),
  }))
  rt.ctx = { systemPrompt: { section: section => sections.set(section.name, section) }, skills: globalSkills }
  rt.botCapabilitySkills = id => (id === 'own-s' ? [{ name: 'alpha', description: 'own alpha skill', content: 'own-alpha' }] : [])
  rt.botCapabilitySkillMember = (id, name) => (id === 'own-s' && name === 'alpha' ? ownAlphaMember : undefined)
  installBotSkills(rt)
  rt.addBotSkillProvider(() => ({
    name: 'plugin-skills',
    list: () => [{ name: 'delta', description: 'shared plugin skill' }],
    get: candidate => ({ content: `plugin-${candidate.name}` }),
  }))
  const agents = Object.fromEntries(['legacy-s', 'selected-s', 'empty-s', 'own-s'].map(id => [id, makeScopedAgent(rt, id)]))
  for (const agent of Object.values(agents)) await rt.syncBotSkillsScope(agent, { awaitReady: true })
  const skill = rt.teamTools.find(tool => tool.name === 'skill' && typeof tool.execute === 'function')
  const section = sections.get('bot-skills')
  const run = (id, name) => skill.execute({ name }, { agent: agents[id], signal: new AbortController().signal })
  const names = async id => (await rt.listBotSkills(id)).map(s => s.name).sort()

  // Legacy Bot without explicit selection gets only Bot-layer plugin skills; host skills require explicit selection.
  assert.deepEqual(await names('legacy-s'), [])
  // Explicit selection grants only host alpha (beta is both unselected and disabled); plugin delta stays.
  assert.deepEqual(await names('selected-s'), ['alpha', 'delta'])
  const selectedText = section.text({ agent: agents['selected-s'] })
  assert.match(selectedText, /- alpha:/)
  assert.match(selectedText, /- delta:/)
  assert.doesNotMatch(selectedText, /- beta:|- gamma:/)
  assert.match(await run('selected-s', 'alpha'), /host-alpha/)
  assert.match(await run('selected-s', 'delta'), /plugin-delta/)
  await assert.rejects(run('selected-s', 'gamma'), /not available/)
  await assert.rejects(run('selected-s', 'beta'), /not available/)
  await assert.rejects(run('legacy-s', 'alpha'), /not available|dshAccess/)
  await assert.rejects(run('legacy-s', 'delta'), /not available|dshAccess/)
  await assert.rejects(run('legacy-s', 'beta'), /not available|dshAccess/)

  // New Bot with empty selection has no host skills and the skill tool is denied.
  assert.deepEqual(await rt.listBotSkills('empty-s'), [])
  assert.equal(section.text({ agent: agents['empty-s'] }), '')
  await assert.rejects(run('empty-s', 'alpha'), /dshAccess|not available/)
  assert.equal(evaluateTool(rt, 'empty-s', 'skill', { held: { isolated: true, added: new Set(['skill']) } }).allow, false)

  // Own capability skill wins over a host skill of the same name; plugin skills stay usable.
  assert.deepEqual(await names('own-s'), ['alpha', 'delta'])
  assert.equal(await run('own-s', 'alpha'), 'own-alpha')
  assert.match(await run('own-s', 'delta'), /plugin-delta/)
  assert.equal(evaluateTool(rt, 'own-s', 'skill').allow, true)
  await assert.rejects(run('own-s', 'gamma'), /not available/)
})

test('persistent terminal tools are hard-disabled even when explicitly listed in selected', () => {
  const held = { isolated: true, added: new Set() }
  const termBot = {
    id: 'term',
    sessionId: 'term-s',
    name: 'Term',
    model: 'custom/chat',
    dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:terminal_open', 'dsh:tool:terminal_send'] },
  }
  const rtTerm = makeRt({ term: termBot })
  assert.equal(evaluateTool(rtTerm, 'term-s', 'terminal_open', { held }).allow, false)
  assert.equal(evaluateTool(rtTerm, 'term-s', 'terminal_send', { held }).allow, false)
  assert.equal(evaluatePromptSection(rtTerm, 'term-s', 'tool:terminal_open'), false)
  assert.equal(evaluatePromptSection(rtTerm, 'term-s', 'tool:terminal_send'), false)
})
