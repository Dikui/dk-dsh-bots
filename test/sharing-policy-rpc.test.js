// End-to-end host wiring for issue 11/12: shareable routes through the real channel,
// rule persistence + rollback, and an ordinary delegate_work refusal without a fake run.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { grantIdentity } from '../src/host/grant-records.js'
import { fakeContext } from './fake-ctx.js'
import { botPermissionSet, findSharingRule, sharingRuleUsable, sharingRoutes } from '../src/host/sharing-policy.js'

function makeTeam() {
  return {
    version: 1,
    mainBotIds: ['a'],
    workspaceId: 'w1',
    bots: {
      a: { id: 'a', name: 'Alpha', role: 'Receiver', sessionId: 'dm-a', createdAt: 1, dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] } },
      b: { id: 'b', name: 'Bravo', role: 'Provider', sessionId: 'dm-b', createdAt: 2, dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:fuga_query'] } },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    works: {},
    questions: {},
    views: {},
    prefs: {},
    revision: 0,
  }
}

test('sharing-rules routes come up through the real channel with persistence and rollback', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-sharing-rpc-'))
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(makeTeam()))
  const ctx = fakeContext()
  let api
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = route => {
    if (route.path === '/api/bot') api = route
    return register(route)
  }
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  rt.resolveAgent = async () => undefined
  await rt.load()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const rpc = async (endpoint, payload) => (await api.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint, payload }),
  }))).json()

  const routes = rt.channelRoutes()
  assert.equal(routes.find(r => r.endpoint === 'sharing-rules-list')?.readOnly, true)
  assert.equal(routes.find(r => r.endpoint === 'sharing-rules-save')?.readOnly, false)

  rt.toolSources = name => name === 'fuga_query' ? [{ pluginId: 'test-plugin', tool: name, version: '1.0.0' }] : []
  const sourceId = 'dsh:tool:fuga_query'
  const sourceIdentity = grantIdentity(rt, sourceId)
  rt.state.bots.b.grantRecords = [{ id: sourceId, identity: sourceIdentity, kind: 'tool' }]
  const empty = await rpc('sharing-rules-list', {})
  assert.equal(empty.ok, true, JSON.stringify(empty.error))
  assert.deepEqual(empty.value.rules, [])
  assert.deepEqual(empty.value.bots.map(b => b.id).sort(), ['a', 'b'])

  const saved = await rpc('sharing-rules-save', { sourceId, sourceIdentity, providerBotId: 'b', receiverBotId: 'a', dataKind: 'project', dataId: 'proj-42', actions: ['summary_read'] })
  assert.equal(saved.ok, true, JSON.stringify(saved.error))
  assert.equal(saved.value.rule.state, 'active')

  const list = await rpc('sharing-rules-list', {})
  assert.equal(list.value.rules.length, 1)
  assert.equal(list.value.rules[0].dataLabel, 'Project: proj-42')

  const middleware = ctx.listeners.get('tools/execute')
  const exec = { agent: { id: 'dm-b' }, name: 'fuga_query', arguments: {} }
  const value = { authorizedSummary: { dataKind: 'project', dataId: 'proj-42', summary: 'on track' }, details: 'private' }
  const run = i => middleware[i] ? middleware[i](exec, () => run(i + 1)) : { isError: false, value }
  await run(0)
  const lookup = rt.teamTools.find(tool => tool.name === 'read_shared_summary')
  const read = () => lookup.execute({ providerBotId: 'b', dataKind: 'project', dataId: 'proj-42' }, { agent: { id: 'dm-a' } })
  assert.equal(await read(), 'on track')

  // a failed save rolls the rule back (no half-written state)
  const save = rt.save
  rt.save = async ({ stage }) => { stage(); throw new Error('simulated write failure') }
  const failed = await rpc('sharing-rules-save', { sourceId, sourceIdentity, providerBotId: 'b', receiverBotId: 'a', dataKind: 'report', dataId: 'rep-9', actions: ['summary_read'] })
  rt.save = save
  assert.match(failed.error.message, /simulated write failure/)
  const afterFailed = await rpc('sharing-rules-list', {})
  assert.equal(afterFailed.value.rules.some(r => r.dataId === 'rep-9'), false)

  // revoke through RPC and confirm the next delivery decision flips
  const revoked = await rpc('sharing-rules-revoke', { ruleId: saved.value.rule.id })
  assert.equal(revoked.ok, true, JSON.stringify(revoked.error))
  assert.equal(revoked.value.rule.state, 'revoked')
  await assert.rejects(read, /No verified/)
  assert.equal(findSharingRule(rt, { providerBotId: 'b', receiverBotId: 'a', dataKind: 'project', dataId: 'proj-42', action: 'summary_read' }), undefined)

  // invalid body -> bot/invalid
  const bad = await rpc('sharing-rules-save', { providerBotId: 'a', receiverBotId: 'a', dataKind: 'project', dataId: 'x', actions: ['summary_read'] })
  assert.equal(bad.error.code, 'bot/invalid')
})

test('delegate_work refuses an ordinary cross-permission delegation before any work is created', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-sharing-dw-'))
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(makeTeam()))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  rt.resolveAgent = async () => undefined
  await rt.load()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  // Give the provider a verifiable tool-source snapshot for the sample tool so its
  // effective permission set contains dsh:tool:fuga_query while the receiver's is empty.
  rt.toolSources = name => (name === 'fuga_query'
    ? [{ pluginId: 'test-plugin', tool: name, version: '1.0.0', scope: { bot: false } }]
    : undefined)
  rt.state.bots.b.grantRecords = [{ id: 'dsh:tool:fuga_query', kind: 'tool', identity: grantIdentity(rt, 'dsh:tool:fuga_query') }]
  assert.deepEqual([...botPermissionSet(rt, 'a')], [])
  assert.deepEqual([...botPermissionSet(rt, 'b')], ['dsh:tool:fuga_query'])
  const tool = rt.teamTools.find(def => def.name === 'delegate_work')
  const exec = { agent: { id: 'dm-a' }, session: { id: 'dm-a' }, arguments: {}, concludeTurn: () => {} }
  const beforeCalls = rt.coordDb ? rt.coordDb.listCalls({ limit: 500 }).length : 0
  let caught
  try {
    await tool.execute({ to: 'Bravo', goal: 'Look up project 42' }, exec)
  } catch (error) {
    caught = error
  }
  assert.ok(caught, 'the ordinary cross-permission delegation must be refused')
  assert.ok(/Ordinary delegation cannot pass/.test(caught.message)
    || /Ordinary delegation cannot pass/.test(String(caught.cause?.message ?? '')), String(caught.message))
  assert.equal(rt.coordDb ? rt.coordDb.listCalls({ limit: 500 }).length : 0, beforeCalls, 'no delegation call is created for a refused cross-permission hop')
})

test('sharing rule is unusable for a provider whose source grant is unverifiable', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-sharing-src-'))
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  const team = makeTeam()
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  rt.resolveAgent = async () => undefined
  await rt.load()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await assert.rejects(sharingRoutes(rt)['sharing-rules-save'].handler({
    body: { providerBotId: 'b', receiverBotId: 'a', dataKind: 'project', dataId: 'proj-42', actions: ['summary_read'] },
  }), /verifiable source/)
  // B's selected id has no live verifiable source in this host: unusable.
  assert.equal(rt.state.capabilities?.sharingRules?.length ?? 0, 0)
  assert.equal(findSharingRule(rt, { providerBotId: 'b', receiverBotId: 'a', dataKind: 'project', dataId: 'proj-42', action: 'summary_read' }), undefined)
})
