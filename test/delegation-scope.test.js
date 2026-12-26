// Bot permission set: positive authority only, in canonical delegation ids.
// dsh:tool:<name> carries the exact selected tool id (no extra prefix), grant
// scopes are `scope:<field>:<value>`, approved extension members and Bot-owned
// tools are `tool:<name>`; folder roots appear only when the Bot holds file tools.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { botPermissionSet } from '../src/host/delegation-scope.js'
import {
  applyExtensionGrantDecision,
  extensionGrantCandidates,
  extensionGrantSummary,
} from '../src/host/extension-grants.js'
import { grantIdentity } from '../src/host/grant-records.js'

// Synthetic world: temp folders and mocked runtime, never real user data.
function world(t, { bots = [] } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-delegation-scope-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const team = join(base, 'team')
  mkdirSync(team, { recursive: true })
  writeFileSync(join(team, 'team.txt'), 'team')
  const state = { bots: {}, rooms: {}, capabilities: { items: {} }, sharedDirs: [] }
  const chatOf = {}
  for (const id of bots) {
    const dir = join(base, `bot-${id}`)
    mkdirSync(dir, { recursive: true })
    chatOf[`dm-${id}`] = id
    state.bots[id] = { id, name: id, sessionId: `dm-${id}`, workDir: dir, extraDirs: [] }
  }
  const extraOf = {}
  const rt = {
    state,
    chatOf: botId => Object.keys(chatOf).find(sid => chatOf[sid] === botId),
    botOf: id => state.bots[id],
    teamFolder: () => team,
    extraDirsOf: ({ botId }) => extraOf[botId] ?? [],
    isBotSession: sid => Object.hasOwn(chatOf, sid),
    selfOf: sid => chatOf[sid],
    toolSources: name => (name === 'fuga_query' || name === 'other_tool' || name === 'web_search'
      ? [{ pluginId: 'test-plugin', tool: name, version: '1.0.0', scope: { resources: ['all'] } }]
      : []),
  }
  return { base, rt, state, chatOf, extraOf, dirOf: id => state.bots[id].workDir }
}

function setSelected(rt, botId, ids = ['dsh:tool:fuga_query']) {
  const bot = rt.state.bots[botId]
  bot.dshAccess = { ...(bot.dshAccess ?? {}), mode: 'restrict', skills: true, deny: [], allow: [], selected: [...ids] }
  bot.grantRecords = ids.map(id => ({ id, kind: 'tool', identity: grantIdentity(rt, id) }))
}

test('dsh:tool grants: the exact selected id is kept; unverified, denied, team-paused, hard-conflict and legacy allow are excluded', (t) => {
  const w = world(t, { bots: ['a', 'b'] })
  setSelected(w.rt, 'a', ['dsh:tool:fuga_query', 'dsh:tool:other_tool'])
  const a = botPermissionSet(w.rt, 'a')
  assert.ok(a.has('dsh:tool:fuga_query'))
  assert.ok(a.has('dsh:tool:other_tool'))
  // a plain dsh:tool grant carries no separate tool entry; only file tools do
  assert.equal(a.has('tool:other_tool'), false)
  assert.equal(a.has('allowed:dsh:dsh:tool:fuga_query'), false)
  assert.equal([...a].some(id => id.startsWith('allowed:') || id.startsWith('disabled:')), false)

  // a deny removes the grant (restriction narrows, it never adds an entry)
  w.rt.state.bots.a.dshAccess.deny = ['fuga_query']
  const denied = botPermissionSet(w.rt, 'a')
  assert.equal(denied.has('dsh:tool:fuga_query'), false)
  assert.ok(denied.has('dsh:tool:other_tool'))

  // a deny-all sentinel '*' removes every grant
  w.rt.state.bots.a.dshAccess.deny = ['*']
  assert.equal(botPermissionSet(w.rt, 'a').has('dsh:tool:fuga_query'), false)
  assert.equal(botPermissionSet(w.rt, 'a').has('dsh:tool:other_tool'), false)

  // wildcard patterns other than '*' are stripped by canonical exact-only normalization
  w.rt.state.bots.a.dshAccess.deny = ['dsh:tool:*']
  assert.equal(botPermissionSet(w.rt, 'a').has('dsh:tool:fuga_query'), true)
  assert.equal(botPermissionSet(w.rt, 'a').has('dsh:tool:other_tool'), true)

  // a legacy allow pattern is not a grant
  w.rt.state.bots.b.dshAccess = { mode: 'restrict', skills: true, deny: [], allow: ['web_search'], selected: [] }
  assert.equal(botPermissionSet(w.rt, 'b').has('tool:web_search'), false)

  // hard-conflict, unowned conflict, and MCP alias names never enter the set even when listed as selected
  w.rt.toolSources = () => [{ pluginId: 'test-plugin', tool: 'subagent', version: '1.0.0' }]
  w.rt.state.bots.b.dshAccess.selected = ['dsh:tool:subagent', 'dsh:tool:job_list', 'dsh:tool:mcp__docs__read']
  w.rt.state.bots.b.grantRecords = [
    { id: 'dsh:tool:subagent', identity: grantIdentity(w.rt, 'dsh:tool:subagent') },
    { id: 'dsh:tool:job_list', identity: 'dsh:tool:job_list' },
    { id: 'dsh:tool:mcp__docs__read', identity: 'dsh:tool:mcp__docs__read' },
  ]
  assert.equal(botPermissionSet(w.rt, 'b').has('tool:subagent'), false)
  assert.equal(botPermissionSet(w.rt, 'b').has('dsh:tool:subagent'), false)
  assert.equal(botPermissionSet(w.rt, 'b').has('dsh:tool:job_list'), false)
  assert.equal(botPermissionSet(w.rt, 'b').has('dsh:tool:mcp__docs__read'), false)

  // an unknown Bot has an empty set; a missing runtime grants nothing
  assert.equal(botPermissionSet(w.rt, 'missing').size, 0)
  assert.equal(botPermissionSet(undefined, 'a').size, 0)
})

test('team pause and personal disable: team-disabled tools are excluded; file tools are granted unless denied', (t) => {
  const w = world(t, { bots: ['a'] })
  setSelected(w.rt, 'a', ['dsh:tool:fuga_query'])
  w.rt.teamTools = [{ name: 'team_tool' }, { name: 'delegate_work' }]
  const before = botPermissionSet(w.rt, 'a')
  assert.equal(before.has('tool:team_tool'), false)
  assert.equal(before.has('dsh:tool:fuga_query'), true)
  // team pause of a file tool removes it from the set for every Bot
  w.rt.teamTools = [{ name: 'read' }]
  const withRead = botPermissionSet(w.rt, 'a')
  assert.ok(withRead.has('tool:read'))
  w.rt.state.capabilities.disabledTools = ['read']
  const paused = botPermissionSet(w.rt, 'a')
  assert.equal(paused.has('tool:read'), false)
  // personal disable of a file tool removes it for that Bot
  w.rt.state.capabilities.disabledTools = []
  w.rt.state.bots.a.dshAccess.deny = ['read']
  assert.equal(botPermissionSet(w.rt, 'a').has('tool:read'), false)
  // a denied dsh tool loses its exact dsh grant
  w.rt.state.bots.a.dshAccess.skills = true
  w.rt.state.bots.a.dshAccess.deny = ['team_tool']
  assert.equal(botPermissionSet(w.rt, 'a').has('tool:team_tool'), false)
  w.rt.state.bots.a.dshAccess.deny = ['fuga_query']
  assert.equal(botPermissionSet(w.rt, 'a').has('dsh:tool:fuga_query'), false)
  // non-file team tools are not part of the set
  w.rt.teamTools = [{ name: 'team_tool' }]
  assert.equal(botPermissionSet(w.rt, 'a').has('tool:team_tool'), false)
})

test('extension grants: the real extensionGrantSummary grants approved members with their stored digest; pending members do not', (t) => {
  const w = world(t, { bots: ['a'] })
  const bot = w.rt.state.bots.a
  const member = (toolName) => ({
    kind: 'mcp-tool', capability: 'cap-a', server: 'cap-a', toolName,
    source: '{"transport":"stdio","command":"node","args":[],"envKeys":[],"account":"acct-1","createdAt":1,"createdBy":"a"}',
  })
  const skill = { kind: 'skill', capability: 'cap-a', name: 'deploy', description: 'Deploy', content: 'steps', source: '{"a":1}' }
  const live = [member('mcp__cap-a__list'), member('mcp__cap-a__write'), skill]
  // real extensionGrantSummary over the real grant module: snapshot, approve one member
  const grantRt = () => ({ ...w.rt, extensionMembersOf: () => live })
  w.rt.extensionGrantSummary = botId => extensionGrantSummary(grantRt(), botId)
  const snap = extensionGrantCandidates(grantRt(), 'a')
  assert.equal(snap.members.length, 0)
  assert.equal(snap.pending.length, 3)
  bot.extensionGrants = applyExtensionGrantDecision(grantRt(), 'a', { approve: [snap.pending[0]] })
  const summary = w.rt.extensionGrantSummary('a')
  assert.deepEqual(summary.members.map(m => m.key), ['mcp__cap-a__list'])
  // current summary members carry no digest: the approved digest lives in bot.extensionGrants
  assert.equal(summary.members[0].digest, undefined)
  const digest = bot.extensionGrants.members['mcp__cap-a__list'].digest
  assert.equal(typeof digest, 'string')
  const a = botPermissionSet(w.rt, 'a')
  assert.ok(a.has(`extension:mcp:mcp__cap-a__list:${digest}`))
  // the still-pending members are not grants
  assert.equal([...a].some(id => id.includes('write') || id.includes('deploy')), false)
  // the stored approved digest is part of the comparison entry
  assert.equal(a.has(`extension:mcp:cap-a:mcp__cap-a__list:${digest}`), true)
  assert.equal([...a].some(id => id.startsWith('extension:mcp:mcp__cap-a__list:') && !id.endsWith(`:${digest}`)), false)
  // an approved skill member is granted; a skill denied by dshAccess is not
  bot.extensionGrants = applyExtensionGrantDecision(grantRt(), 'a', { approve: [snap.pending[2]] })
  const skillDigest = bot.extensionGrants.members.deploy.digest
  assert.ok(botPermissionSet(w.rt, 'a').has(`extension:skill:deploy:${skillDigest}`))
  bot.dshAccess = { mode: 'restrict', skills: true, deny: ['skill'], allow: [], selected: [] }
  assert.equal([...botPermissionSet(w.rt, 'a')].some(id => id.startsWith('extension:skill:')), false)
  // no live summary means no extension grants
  w.rt.extensionGrantSummary = undefined
  assert.equal([...botPermissionSet(w.rt, 'a')].some(id => id.startsWith('extension:')), false)
})

test('folder scope: roots appear only when the Bot holds file tools; read/write mode is kept; no widening on invalid scope', (t) => {
  const w = world(t, { bots: ['a', 'b'] })
  const shared = join(w.base, 'shared')
  mkdirSync(shared, { recursive: true })
  w.rt.state.sharedDirs = [{ path: shared, bots: ['a'], mode: 'read' }]
  const dirA = realpathSync(w.dirOf('a'))
  // no file tool -> no folder entries at all (a tool grant is not a file tool)
  assert.equal([...botPermissionSet(w.rt, 'a')].some(id => id.startsWith('folder:')), false)
  setSelected(w.rt, 'a', ['dsh:tool:fuga_query'])
  assert.equal([...botPermissionSet(w.rt, 'a')].some(id => id.startsWith('folder:')), false)
  // a file tool turns the authorized folder roots into scope
  w.rt.teamTools = [{ name: 'read' }]
  const withRead = botPermissionSet(w.rt, 'a')
  assert.ok(withRead.has(`folder:${dirA}:write`))
  assert.ok(withRead.has(`folder:${realpathSync(shared)}:read`))
  assert.equal(withRead.has(`folder:${realpathSync(shared)}:write`), false)
  assert.equal(withRead.has(`folder:${dirA}:read`), false)
  // another Bot's folder never appears in this Bot's set
  assert.equal([...withRead].some(id => id.includes('bot-b')), false)
  // a shared entry whose share is widened to write for this Bot shows write
  w.rt.state.sharedDirs = [{ path: shared, bots: ['a'], mode: 'write' }]
  assert.ok(botPermissionSet(w.rt, 'a').has(`folder:${realpathSync(shared)}:write`))
  // removing the file tool removes the folder entries
  w.rt.state.sharedDirs = []
  w.rt.teamTools = [{ name: 'fuga_query' }]
  assert.equal([...botPermissionSet(w.rt, 'a')].some(id => id.startsWith('folder:')), false)
  // a configured folder that disappeared does NOT widen to the team folder
  w.rt.teamTools = [{ name: 'write' }]
  w.rt.state.sharedDirs = []
  w.rt.state.bots.a.workDir = join(w.base, 'missing-folder')
  const broken = botPermissionSet(w.rt, 'a')
  assert.equal([...broken].some(id => id.startsWith('folder:')), false)
  assert.equal(broken.has('unverifiable:folder:a'), true)
  assert.equal([...broken].some(id => id.includes(realpathSync(join(w.base, 'team')))), false)
  // an existing extra approved folder is part of the scope
  w.rt.state.bots.a.workDir = dirA
  w.rt.state.sharedDirs = []
  const extra = join(w.base, 'extra')
  mkdirSync(extra, { recursive: true })
  w.extraOf.a = [extra]
  assert.ok(botPermissionSet(w.rt, 'a').has(`folder:${realpathSync(extra)}:write`))
  // secrets granted to a Bot appear in its permission set as secret:<name>
  w.rt.state.secrets = { secrets: [{ name: 'API_KEY', scope: ['a'] }, { name: 'SHARED', scope: 'all' }] }
  const withSecrets = botPermissionSet(w.rt, 'a')
  assert.equal(withSecrets.has('secret:API_KEY'), true)
  assert.equal(withSecrets.has('secret:SHARED'), true)
  assert.equal(botPermissionSet(w.rt, 'b').has('secret:API_KEY'), false)
  assert.equal(botPermissionSet(w.rt, 'b').has('secret:SHARED'), true)
})

test('resource scope: verifiable source scope dimensions are part of the set; a narrower Bot differs', (t) => {
  const w = world(t, { bots: ['a', 'b'] })
  w.rt.state.capabilities.items = {
    'crm-cap': { name: 'crm-cap', kind: 'mcp', account: 'acct-1', projects: ['p-1'] },
  }
  w.rt.state.bots.a.capabilities = ['crm-cap']
  const grantSource = () => [{
    pluginId: 'test-plugin', tool: 'fuga_query', version: '1.0.0',
    scope: { accounts: ['acct-a'], projects: ['proj-1'] },
  }]
  w.rt.toolSources = grantSource
  w.rt.state.bots.a.dshAccess = { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:fuga_query'] }
  w.rt.state.bots.a.grantRecords = [{ id: 'dsh:tool:fuga_query', identity: grantIdentity(w.rt, 'dsh:tool:fuga_query') }]
  const a = botPermissionSet(w.rt, 'a')
  assert.ok(a.has('scope:accounts:acct-a'))
  assert.ok(a.has('scope:projects:proj-1'))
  assert.ok(a.has('scope:account:acct-1'))
  assert.ok(a.has('scope:project:p-1'))
  // a Bot without grants or capabilities has no scope entries
  setSelected(w.rt, 'b', [])
  const b = botPermissionSet(w.rt, 'b')
  assert.equal([...b].some(id => id.startsWith('scope:')), false)
  // a removed capability attachment drops its scope
  w.rt.state.bots.a.capabilities = []
  assert.equal(botPermissionSet(w.rt, 'a').has('scope:account:acct-1'), false)
})

test('permission sets compare by exact membership: a callee superset is visible as a difference', (t) => {
  const w = world(t, { bots: ['a', 'b'] })
  setSelected(w.rt, 'a', ['dsh:tool:fuga_query'])
  setSelected(w.rt, 'b', ['dsh:tool:fuga_query', 'dsh:tool:other_tool'])
  const a = botPermissionSet(w.rt, 'a')
  const b = botPermissionSet(w.rt, 'b')
  const extra = [...b].filter(id => !a.has(id))
  assert.deepEqual(extra.sort(), ['dsh:tool:other_tool'])
  assert.deepEqual([...a].filter(id => !b.has(id)), [])
  // identical grants (and no file tools) leave no difference at all
  w.rt.state.bots.b.dshAccess.selected = ['dsh:tool:fuga_query']
  w.rt.state.bots.b.grantRecords = w.rt.state.bots.a.grantRecords.map(record => ({ ...record }))
  assert.deepEqual([...botPermissionSet(w.rt, 'b')].filter(id => !a.has(id)), [])
})
