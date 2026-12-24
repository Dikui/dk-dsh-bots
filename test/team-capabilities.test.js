import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildTeamCapabilities } from '../src/host/team-capabilities.js'
import { grantIdentity } from '../src/host/grant-records.js'

const SECRET = `${crypto.randomUUID()}`
const order = rows => {
  const kinds = { tool: 0, skill: 1, mcp: 2, plugin: 3, pack: 4 }
  const sources = { builtin: 0, custom: 1, dsh: 2 }
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1]
    const b = rows[i]
    const delta = (kinds[a.kind] - kinds[b.kind]) || (sources[a.source] - sources[b.source])
      || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    assert.ok(delta <= 0, `unstable order: ${a.id} then ${b.id}`)
  }
}

function fixture(overrides = {}) {
  const tools = [
    { name: 'lookup', description: 'Look up ${SECRET}\n  records\tquickly', execute: () => SECRET },
    { name: 'plugin_manager', description: 'Manage plugins' },
    { name: 'schedule_create', description: 'Schedule' },
    { name: 'write', description: 'Write workspace files', execute: () => SECRET },
    { name: 'ask_user_question', description: 'Ask' },
    { name: 'subagent', description: 'Delegate' },
    { name: 'job_list', description: 'List jobs' },
    { name: 'list_capabilities', description: 'Team tool' },
    { name: 'mcp__docs__search', description: `Search docs ${SECRET}` },
    { name: 'mcp__docs__fetch', description: 'Fetch docs' },
    { name: 'mcp__partial__one', description: 'One' },
    { name: 'mcp__partial__two', description: 'Two' },
    { name: 'mcp__off__one', description: 'Off one' },
    { name: 'mcp__off__two', description: 'Off two' },
  ]
  const skills = [
    { name: 'guide', description: 'Guide\nwith   whitespace', content: SECRET, invocation: { modelInvocable: true } },
    { name: 'hidden', description: 'Hidden from model', content: SECRET, invocation: { modelInvocable: false } },
  ]
  const pluginInventory = {
    entries: [
      { entryId: 'plugin-a', name: 'plugin-a-name', enabled: true, meta: { title: { zh: SECRET, en: 'Alpha Plugin' } }, config: { token: SECRET } },
      { entryId: 'plugin-off', name: 'Off Plugin', enabled: false, secret: SECRET },
    ],
  }
  const pluginInventoryService = {
    get entries() { return pluginInventory.entries },
    get optionalPlugins() { return {} },
  }
  const ctx = {
    get(name) {
      if (name === 'tools') return { getAll: () => tools }
      if (name === 'skills') return { list: async () => skills }
      if (name === 'pluginInventory') return pluginInventoryService
      return undefined
    },
  }
  const state = {
    mainBotIds: ['legacy-inherit'],
    bots: {
      'legacy-inherit': {
        id: 'legacy-inherit', name: 'Legacy Inherit', packs: ['verified-work', 'team-pack'],
      },
      'legacy-partial': {
        id: 'legacy-partial', name: 'Legacy Partial', capabilities: ['custom-mcp', 'pending-mcp'],
        dshAccess: { mode: 'restrict', skills: true, deny: [], allow: ['lookup', 'mcp__partial__one'] },
      },
      'selected': {
        id: 'selected', name: 'Selected Bot', capabilities: ['team-pack'],
        dshAccess: {
          mode: 'restrict', skills: true, deny: ['mcp__off__one'], allow: ['lookup', 'mcp__off__two'],
          selected: [
            'dsh:tool:lookup', 'dsh:tool:schedule_create', 'dsh:tool:gone_tool',
            'dsh:skill:guide', 'dsh:skill:gone-skill', 'dsh:skill:hidden',
            'dsh:mcp:docs:mcp__docs__search',
            'dsh:mcp:partial:mcp__partial__one', 'dsh:mcp:partial:mcp__partial__missing',
            'dsh:mcp:off:mcp__off__one',
            'dsh:mcp:gone:mcp__gone__probe',
            'dsh:plugin:plugin-a',
          ],
        },
      },
    },
    capabilities: {
      items: {
        'custom-mcp': {
          name: 'custom-mcp', kind: 'mcp', transport: 'stdio', command: '/bin/secret', args: ['--token', SECRET],
          env: { TOKEN: SECRET }, headers: { Authorization: SECRET }, url: `https://secret/${SECRET}`, approved: true,
          description: 'Custom stdio', createdBy: 'selected', createdAt: 1, updatedAt: 1,
        },
        'pending-mcp': {
          name: 'pending-mcp', kind: 'mcp', transport: 'stdio', command: 'npx', approved: false,
          description: 'Needs approval', createdBy: 'selected', createdAt: 1, updatedAt: 1,
        },
        'custom-skill': {
          name: 'custom-skill', kind: 'skill', description: 'Custom skill\nbody', content: SECRET, ownedSecrets: [SECRET],
          createdBy: 'selected', createdAt: 1, updatedAt: 1,
        },
        'test-first': {
          name: 'test-first', kind: 'skill', description: 'Saved override', content: SECRET,
          createdBy: 'selected', createdAt: 1, updatedAt: 1,
        },
        'team-pack': {
          name: 'team-pack', kind: 'pack', description: 'Team pack', items: ['custom-skill', 'test-first'],
          createdBy: 'selected', createdAt: 1, updatedAt: 1,
        },
      },
      disabledNames: ['custom-skill', 'custom-mcp', 'verified-work'],
      disabledTools: ['lookup', 'write'],
      disabledSkills: ['guide'],
      disabledMcpServers: ['docs'],
      ...overrides,
    },
  }
  const rt = {
    state,
    ctx,
    teamTools: tools.filter(def => def.name === 'list_capabilities'),
    isMainBot: id => id === 'legacy-inherit',
    isBotSession: id => id === 'selected' || id === 'legacy-partial',
    selfOf: id => id,
    botOf: id => state.bots[id],
  }
  // Give the selected fixture real, deterministic identities; legacy rules give nothing.
  rt.toolSources = name => tools.some(t => t.name === name) ? { pluginId: 'fixture', version: '1', fingerprint: 'fixture' } : undefined
  rt.skillSources = name => skills.some(t => t.name === name) ? { package: 'fixture', version: '1' } : undefined
  rt.mcpSources = server => ['docs', 'partial', 'off', 'gone'].includes(server) ? { server, fingerprint: 'fixture' } : undefined
  const bot = state.bots.selected
  bot.grantRecords = bot.dshAccess.selected.map(id => ({ id, kind: id.split(':')[1], identity: grantIdentity(rt, id) })).filter(r => r.identity)
  bot.pendingLegacyIds = bot.dshAccess.selected.filter(id => !bot.grantRecords.some(r => r.id === id))
  // Built-ins are merged by the host library view; add them for this unit fixture.
  return { rt, tools }
}

test('team catalog returns a stable, sanitized read-only projection with shared and DSH rows', async () => {
  const { rt } = fixture()
  const before = JSON.stringify(rt.state)
  const first = await buildTeamCapabilities(rt)
  const second = await buildTeamCapabilities(rt)
  assert.deepEqual(first, second)
  assert.equal(JSON.stringify(rt.state), before, 'catalog generation must not mutate state')
  const rows = first.items
  assert.ok(Array.isArray(rows))
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length, 'ids are unique')
  order(rows)
  const serialized = JSON.stringify(first)
  assert.equal(serialized.includes(SECRET), false, 'secrets/config/content are never serialized')
  for (const forbidden of ['ownedSecrets', 'createdBy', 'createdAt', 'updatedAt']) assert.equal(serialized.includes(forbidden), false, forbidden)
  for (const row of rows) {
    assert.equal(typeof row.id, 'string')
    assert.equal(typeof row.name, 'string')
    assert.ok(['tool', 'skill', 'mcp', 'plugin', 'pack'].includes(row.kind))
    assert.ok(['builtin', 'custom', 'dsh'].includes(row.source))
    assert.ok(['team', 'host'].includes(row.scope))
    assert.ok(['active', 'pending', 'blocked', 'disabled', 'missing'].includes(row.status))
    assert.equal(typeof row.readOnly, 'boolean')
    assert.equal(typeof row.isolatable, 'boolean')
    assert.equal(typeof row.teamDisabled, 'boolean')
    assert.ok(Array.isArray(row.assignedBots))
    assert.deepEqual(row.assignedBotIds, row.assignedBots.map(bot => bot.id))
    assert.equal(typeof row.meta.assignable, 'boolean')
    assert.ok(Array.isArray(row.meta.reasons))
  }
})

test('shared library: built-ins, saved shadows, MCP approval, packs and pause states', async () => {
  const { rt } = fixture()
  const rows = (await buildTeamCapabilities(rt)).items
  const byId = new Map(rows.map(row => [row.id, row]))
  const builtinSkill = byId.get('builtin:prove-it-works')
  assert.equal(builtinSkill.readOnly, true)
  assert.equal(builtinSkill.source, 'builtin')
  assert.equal(builtinSkill.isolatable, true)
  assert.equal(builtinSkill.teamKind, 'shared')
  assert.ok(builtinSkill.description)
  assert.equal(builtinSkill.assignedBotIds.includes('legacy-inherit'), false, 'paused pack does not credit its children')

  const saved = byId.get('custom:test-first')
  assert.equal(saved.source, 'custom')
  assert.equal(saved.readOnly, false)
  assert.equal(byId.has('builtin:test-first'), false, 'saved item shadows built-in')

  const customPack = byId.get('custom:team-pack')
  assert.equal(customPack.readOnly, false)
  assert.deepEqual(customPack.meta.members, ['custom-skill', 'test-first'])
  assert.deepEqual(customPack.meta.blockedMembers, ['custom-skill'])
  assert.equal(customPack.status, 'active')
  assert.deepEqual(customPack.assignedBots.map(bot => bot.id), ['legacy-inherit', 'selected'])
  const legacyPack = customPack.assignedBots.find(bot => bot.id === 'legacy-inherit')
  assert.equal(legacyPack.mode, 'catalog')
  assert.equal(legacyPack.effective, true)
  assert.deepEqual(legacyPack.blockedMembers, ['custom-skill'])

  const builtinPack = byId.get('builtin:verified-work')
  assert.equal(builtinPack.status, 'blocked')
  assert.equal(builtinPack.teamDisabled, true)
  assert.equal(builtinPack.teamKind, 'shared')
  assert.equal(builtinPack.meta.assignable, true, 'paused library items stay configurable')
  assert.deepEqual(builtinPack.meta.reasons, ['team-disabled'])
  assert.deepEqual(builtinPack.meta.members, ['prove-it-works', 'verification-skill', 'bug-fix-goal', 'blast-radius', 'sharpen-ask'])
  assert.equal(builtinPack.assignedBots.find(bot => bot.id === 'legacy-inherit').effective, false)
  // legacy-inherit holds both team-pack (contains the saved override) and verified-work.
  assert.equal(byId.get('custom:test-first').assignedBots.find(bot => bot.id === 'legacy-inherit').effective, true)

  const pausedLeaf = byId.get('custom:custom-skill')
  assert.equal(pausedLeaf.teamDisabled, true)
  assert.equal(pausedLeaf.status, 'blocked')
  assert.ok(pausedLeaf.assignedBotIds.includes('legacy-inherit'), 'paused leaf stays configured through an active pack')
  assert.deepEqual(pausedLeaf.assignedBots.find(bot => bot.id === 'legacy-inherit').blockedReasons, ['team-disabled'])

  const pausedMcp = byId.get('custom:custom-mcp')
  assert.equal(pausedMcp.status, 'blocked')
  assert.deepEqual(pausedMcp.meta.reasons, ['team-disabled'])
  assert.equal(pausedMcp.meta.transport, 'stdio')
  assert.equal(pausedMcp.meta.approved, true)
  assert.equal(pausedMcp.readOnly, false)

  const pending = byId.get('custom:pending-mcp')
  assert.equal(pending.status, 'pending')
  assert.deepEqual(pending.meta.reasons, ['not-approved'])
  assert.equal(pending.meta.approved, false)
  assert.equal(pending.meta.assignable, true)
  assert.deepEqual(pending.assignedBots.find(bot => bot.id === 'legacy-partial'), {
    id: 'legacy-partial', name: 'Legacy Partial', isMain: false, mode: 'always', effective: false,
    blockedReasons: ['not-approved'],
  })
  assert.equal(pending.assignedBotIds.includes('legacy-inherit'), false)
})

test('DSH tools, skills, plugins and pause controls reflect isolation boundaries', async () => {
  const { rt } = fixture()
  const rows = (await buildTeamCapabilities(rt)).items
  const byId = new Map(rows.map(row => [row.id, row]))
  assert.equal(byId.has('dsh:tool:list_capabilities'), false, 'team tools are not DSH host allocations')
  const internal = byId.get('builtin:tool:list_capabilities')
  assert.equal(internal.meta.assignable, false)
  assert.equal(internal.teamKind, undefined)
  assert.equal(byId.has('dsh:tool:write'), true)
  assert.equal(byId.has('dsh:tool:skill'), false, 'skills are represented by their own rows')

  const lookup = byId.get('dsh:tool:lookup')
  assert.equal(lookup.status, 'blocked')
  assert.equal(lookup.teamDisabled, true)
  assert.equal(lookup.teamKind, 'tool')
  assert.equal(lookup.teamName, 'lookup')
  assert.equal(lookup.readOnly, true)
  assert.equal(lookup.isolatable, true)
  assert.equal(lookup.meta.assignable, true)
  assert.equal(lookup.meta.revocable, true)
  assert.equal(lookup.description.includes(SECRET), false)
  assert.equal(lookup.description.includes('\n'), false)
  const lookupLegacy = lookup.assignedBots.find(bot => bot.id === 'legacy-inherit')
  assert.equal(lookupLegacy, undefined, 'legacy inheritance is no longer a grant')
  const lookupPartial = lookup.assignedBots.find(bot => bot.id === 'legacy-partial')
  assert.equal(lookupPartial, undefined, 'legacy allow is no longer a grant')
  const lookupSelected = lookup.assignedBots.find(bot => bot.id === 'selected')
  assert.equal(lookupSelected.mode, 'selected')
  assert.equal(lookupSelected.effective, false)
  assert.deepEqual(lookupSelected.blockedReasons, ['team-disabled'])
  assert.equal(lookup.assignedBotIds.includes('legacy-partial'), false, 'legacy allow alone cannot grant')
  assert.equal(byId.get('dsh:tool:plugin_manager').assignedBotIds.includes('legacy-inherit'), false)
  assert.equal(byId.get('dsh:tool:schedule_create').assignedBotIds.includes('legacy-inherit'), false, 'restricted legacy tools are not inherited')
  assert.equal(byId.get('dsh:tool:schedule_create').assignedBots.find(bot => bot.id === 'selected').effective, true)

  const workspace = byId.get('dsh:tool:write')
  assert.equal(workspace.status, 'blocked')
  assert.equal(workspace.isolatable, true)
  assert.equal(workspace.readOnly, true)
  assert.equal(workspace.teamDisabled, true)
  assert.equal(workspace.teamKind, 'tool')
  assert.equal(workspace.meta.assignable, true)
  assert.deepEqual(workspace.meta.reasons, ['team-disabled'])
  assert.deepEqual(workspace.assignedBots, [])

  for (const name of ['ask_user_question', 'subagent', 'job_list']) {
    const conflict = byId.get(`dsh:tool:${name}`)
    assert.equal(conflict.status, 'disabled')
    assert.equal(conflict.isolatable, false)
    assert.equal(conflict.meta.assignable, false)
    assert.deepEqual(conflict.meta.reasons, ['hard-conflict'])
    assert.equal(conflict.teamKind, undefined)
    assert.deepEqual(conflict.assignedBots, [])
  }

  const guide = byId.get('dsh:skill:guide')
  assert.equal(guide.status, 'blocked')
  assert.equal(guide.teamKind, 'skill')
  assert.equal(guide.teamName, 'guide')
  assert.equal(guide.isolatable, true)
  assert.equal(guide.description, 'Guide with whitespace')
  assert.equal(guide.assignedBots.find(bot => bot.id === 'legacy-inherit'), undefined)
  assert.equal(guide.assignedBots.find(bot => bot.id === 'selected').effective, false)
  assert.ok(guide.assignedBots.find(bot => bot.id === 'selected').blockedReasons.includes('team-disabled'))
  assert.equal(guide.assignedBotIds.includes('legacy-partial'), false, 'restrict mode does not inherit DSH skills')
  assert.equal(byId.get('dsh:skill:hidden').status, 'missing', 'hidden runtime skill referenced by selection stays revocable')
  assert.equal(byId.has('dsh:skill:custom-skill'), false)

  for (const [pluginId, status, enabledReasons] of [
    ['plugin-a', 'active', ['plugin-not-isolatable']],
    ['plugin-off', 'disabled', ['plugin-not-isolatable', 'source-disabled']],
  ]) {
    const plugin = byId.get(`dsh:plugin:${pluginId}`)
    assert.equal(plugin.status, status)
    assert.equal(plugin.isolatable, false)
    assert.equal(plugin.readOnly, true)
    assert.equal(plugin.meta.assignable, false)
    assert.equal(plugin.meta.revocable, false)
    assert.deepEqual(plugin.meta.reasons, enabledReasons)
    assert.deepEqual(plugin.assignedBots, [])
  }
  assert.equal(byId.get('dsh:plugin:plugin-a').label, 'Alpha Plugin')
})

test('DSH MCP: legacy partial grants yield exact snapshots, selection and team pause are distinct', async () => {
  const { rt } = fixture()
  const rows = (await buildTeamCapabilities(rt)).items
  const byId = new Map(rows.map(row => [row.id, row]))

  const docs = byId.get('dsh:mcp:docs')
  assert.equal(docs.status, 'blocked')
  assert.equal(docs.teamKind, 'mcp')
  assert.equal(docs.teamName, 'docs')
  assert.equal(docs.teamDisabled, true)
  assert.equal(docs.isolatable, true)
  assert.equal(docs.meta.assignable, true)
  assert.deepEqual(docs.meta.reasons, ['team-disabled'])
  assert.deepEqual(docs.assignedBots.find(bot => bot.id === 'selected'), {
    id: 'selected', name: 'Selected Bot', isMain: false, mode: 'selected', effective: false,
    blockedReasons: ['team-disabled'], selectedIds: ['dsh:mcp:docs:mcp__docs__search'],
  })
  assert.equal(docs.assignedBots.find(bot => bot.id === 'legacy-inherit'), undefined)

  const partial = byId.get('dsh:mcp:partial')
  assert.equal(partial.teamDisabled, false)
  const partialLegacy = partial.assignedBots.find(bot => bot.id === 'legacy-partial')
  assert.equal(partialLegacy, undefined, 'legacy allow cannot grant')
  assert.deepEqual(partial.assignedBots.find(bot => bot.id === 'selected'), {
    id: 'selected', name: 'Selected Bot', isMain: false, mode: 'selected', effective: true,
    selectedIds: ['dsh:mcp:partial:mcp__partial__one'],
  })

  const off = byId.get('dsh:mcp:off')
  assert.equal(off.assignedBotIds.includes('legacy-inherit'), false)
  // The selected Bot explicitly selected only off__one, which its deny blocks.
  // The legacy allow off__two must not leak into an explicit selection.
  const offSelected = off.assignedBots.find(bot => bot.id === 'selected')
  assert.equal(offSelected.effective, false)
  assert.deepEqual(offSelected.blockedReasons, ['bot-denied'])
  assert.deepEqual(offSelected.selectedIds, ['dsh:mcp:off:mcp__off__one'])
  assert.equal(partial.assignedBotIds.includes('legacy-partial'), false)
  assert.equal(off.assignedBotIds.includes('legacy-partial'), false)
})

test('missing selected DSH references are read-only revocable placeholders, not new assignments', async () => {
  const { rt } = fixture()
  const rows = await buildTeamCapabilities(rt)
  const byId = new Map(rows.items.map(row => [row.id, row]))

  for (const [id, name, kind] of [
    ['dsh:tool:gone_tool', 'gone_tool', 'tool'],
    ['dsh:skill:gone-skill', 'gone-skill', 'skill'],
    ['dsh:skill:hidden', 'hidden', 'skill'],
    ['dsh:mcp:gone', 'gone', 'mcp'],
    ['dsh:mcp:partial:mcp__partial__missing', 'mcp__partial__missing', 'mcp'],
  ]) {
    const row = byId.get(id)
    assert.ok(row, `missing placeholder ${id}`)
    assert.equal(row.name, name)
    assert.equal(row.kind, kind)
    assert.equal(row.source, 'dsh')
    assert.equal(row.scope, 'host')
    assert.equal(row.status, 'missing')
    assert.equal(row.readOnly, true)
    assert.equal(row.isolatable, true)
    assert.equal(row.meta.missing, true)
    assert.equal(row.meta.assignable, false)
    assert.equal(row.meta.revocable, true)
    assert.deepEqual(row.meta.reasons, ['selected-item-missing'])
    assert.deepEqual(row.assignedBotIds, ['selected'])
    const rel = row.assignedBots[0]
    assert.equal(rel.mode, 'selected')
    assert.equal(rel.effective, false)
    assert.ok(rel.blockedReasons.includes('missing'))
    assert.ok(rel.selectedIds.length > 0)
    for (const selectedId of rel.selectedIds) assert.equal(typeof selectedId, 'string')
  }
  assert.deepEqual(byId.get('dsh:mcp:partial:mcp__partial__missing').assignedBots[0].selectedIds,
    ['dsh:mcp:partial:mcp__partial__missing'])
  assert.equal(byId.get('dsh:mcp:partial:mcp__partial__missing').label, 'partial:mcp__partial__missing')
  assert.deepEqual(byId.get('dsh:mcp:gone').assignedBots[0].selectedIds, ['dsh:mcp:gone:mcp__gone__probe'])
  assert.equal(byId.has('dsh:plugin:plugin-a'), true, 'selected plugin ids are ignored by policy, not shown as missing')
  assert.equal(byId.get('dsh:plugin:plugin-a').status, 'active')
  assert.equal(rows.items.some(row => row.id === 'dsh:tool:selected_missing_not_referenced'), false)
})
