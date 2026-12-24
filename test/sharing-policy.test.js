// Issue 11/12 host policy unit tests: sharing rule storage (user-only routes),
// stable-identity rule matching, source-permission re-check on revoke, and the
// delegation-chain permission/isolation checks.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { grantIdentity } from '../src/host/grant-records.js'
import {
  botPermissionSet,
  canDeliverWorkResult,
  captureSharedSummary,
  readSharedSummary,
  chainCrossesPermissions,
  chainPermissionIntersection,
  delegationAdmissionRefusal,
  delegationChainCheck,
  delegationIsolationCheck,
  findSharingRule,
  isolatedCallContext,
  permissionsDiffer,
  sharingRuleUsable,
  sharingRoutes,
  sharingRulesView,
} from '../src/host/sharing-policy.js'

function makeRt({ selected = ['dsh:tool:fuga_query'], receiveSelected = [] } = {}) {
  const bots = {
    a: { id: 'a', name: 'Alpha', sessionId: 'dm-a', dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: receiveSelected } },
    b: { id: 'b', name: 'Bravo', sessionId: 'dm-b', dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected } },
    c: { id: 'c', name: 'Charlie', sessionId: 'dm-c', dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected } },
  }
  const rt = {
    state: { bots, capabilities: {}, externalTools: [] },
    // live trusted source for the three sample tools, so grantIdentity can sign them
    toolSources: name => (['fuga_query', 'other_tool', 'web_search'].includes(name)
      ? [{ pluginId: 'test-plugin', tool: name, version: '1.0.0', scope: { bot: false } }]
      : []),
    botOf: id => bots[id],
    selfOf: session => Object.keys(bots).find(id => bots[id].sessionId === session),
    chatOf: id => ({ a: 'dm-a', b: 'dm-b', c: 'dm-c' }[id]),
    workOf: () => undefined,
    resolveWorkForSession: () => undefined,
    isMain: () => false,
    commitTeamAvailability: async (fn) => {
      let staged
      const commit = async ({ apply, rollback }) => {
        staged = { apply, rollback }
        staged.rolledBack = false
      }
      const value = await fn(commit)
      staged?.apply?.()
      return value
    },
    coordDb: undefined,
  }
  return rt
}

// Models the real grant-record contract: a selected id is effective only with a
// matching signed grant record whose identity equals the live source digest.
function setSelected(rt, botId, ids) {
  const bot = rt.state.bots[botId]
  bot.dshAccess = { ...bot.dshAccess, selected: [...ids] }
  bot.grantRecords = ids.map(id => ({ id, kind: 'tool', identity: grantIdentity(rt, id) }))
}

async function route(rt, endpoint, body) {
  const routes = sharingRoutes(rt)
  assert.ok(routes[endpoint], `missing route ${endpoint}`)
  if (endpoint === 'sharing-rules-save') body = { sourceId: 'dsh:tool:fuga_query', sourceIdentity: grantIdentity(rt, 'dsh:tool:fuga_query'), ...body }
  return routes[endpoint].handler({ body })
}

test('sharing rules: user-only routes list/save/revoke with stable bot identities', async () => {
  const rt = makeRt()
  const routes = sharingRoutes(rt)
  assert.equal(routes['sharing-rules-list'].readOnly, true)
  assert.equal(routes['sharing-rules-save'].readOnly, false)
  assert.equal(routes['sharing-rules-revoke'].readOnly, false)

  setSelected(rt, 'b', ['dsh:tool:fuga_query'])
  const empty = await route(rt, 'sharing-rules-list', {})
  assert.deepEqual(empty.rules, [])
  assert.deepEqual(empty.bots.map(b => b.id), ['a', 'b', 'c'])
  assert.ok(empty.dataKinds.length > 0)
  assert.ok(empty.actions.some(a => a.id === 'summary_read'))

  await assert.rejects(
    () => route(rt, 'sharing-rules-save', { providerBotId: 'b', receiverBotId: 'a', dataKind: 'project', dataId: 'p1', actions: ['raw'] }),
    error => error.code === 'bot/invalid')

  const saved = await route(rt, 'sharing-rules-save', { providerBotId: 'b', receiverBotId: 'a', dataKind: 'project', dataId: 'proj-42', actions: ['summary_read'] })
  assert.equal(saved.rule.state, 'active')
  assert.equal(saved.rule.providerBotId, 'b')
  assert.equal(saved.rule.receiverBotId, 'a')
  assert.equal(saved.rule.dataKind, 'project')
  assert.equal(saved.rule.dataId, 'proj-42')
  assert.deepEqual(saved.rule.actions, ['summary_read'])
  assert.equal(saved.rule.dataLabel, 'Project: proj-42')

  const view = sharingRulesView(rt)
  assert.equal(view.rules.length, 1)
  assert.equal(view.rules[0].providerName, 'Bravo')
  assert.equal(view.rules[0].receiverName, 'Alpha')

  // duplicate save is idempotent
  const again = await route(rt, 'sharing-rules-save', { providerBotId: 'b', receiverBotId: 'a', dataKind: 'project', dataId: 'proj-42', actions: ['summary_read'] })
  assert.equal(again.rule.id, saved.rule.id)

  // edit/extend an existing rule
  const edited = await route(rt, 'sharing-rules-save', { ruleId: saved.rule.id, providerBotId: 'b', receiverBotId: 'a', dataKind: 'report', dataId: 'rep-9', actions: ['summary_read'] })
  assert.equal(edited.rule.dataKind, 'report')
  assert.equal(edited.rule.dataId, 'rep-9')

  // direction swap needs a new rule, not an edit
  await assert.rejects(
    () => route(rt, 'sharing-rules-save', { ruleId: saved.rule.id, providerBotId: 'a', receiverBotId: 'b', dataKind: 'report', dataId: 'rep-9', actions: ['summary_read'] }),
    error => error.code === 'bot/invalid')

  // revoke makes it unusable immediately and keeps it in the list as revoked
  const revoked = await route(rt, 'sharing-rules-revoke', { ruleId: saved.rule.id, reason: 'project ended' })
  assert.equal(revoked.ok, true)
  assert.equal(revoked.rule.state, 'revoked')
  assert.equal(revoked.rule.revokedReason, 'project ended')
  const after = sharingRulesView(rt)
  assert.equal(after.rules.length, 1)
  assert.equal(after.rules[0].state, 'revoked')
  assert.equal(after.revoked.length, 1)
  assert.equal(findSharingRule(rt, { providerBotId: 'b', receiverBotId: 'a', dataKind: 'report', dataId: 'rep-9', action: 'summary_read' }), undefined)
})

test('sharing rules: provider source permission loss disables the rule on the next delivery', async () => {
  const rt = makeRt()
  setSelected(rt, 'b', ['dsh:tool:fuga_query'])
  const saved = await route(rt, 'sharing-rules-save', { providerBotId: 'b', receiverBotId: 'a', dataKind: 'project', dataId: 'p7', actions: ['summary_read'] })
  assert.ok(findSharingRule(rt, { providerBotId: 'b', receiverBotId: 'a', dataKind: 'project', dataId: 'p7', action: 'summary_read' }))
  assert.equal(sharingRuleUsable(rt, saved.rule, 'summary_read'), true)

  // provider loses its selected source tool: the rule can no longer deliver
  setSelected(rt, 'b', ['dsh:tool:other_tool'])
  assert.equal(sharingRuleUsable(rt, saved.rule, 'summary_read'), false)
  assert.equal(findSharingRule(rt, { providerBotId: 'b', receiverBotId: 'a', dataKind: 'project', dataId: 'p7', action: 'summary_read' }), undefined)

  // restoring the source permission (same identity, same scope) re-enables it
  setSelected(rt, 'b', ['dsh:tool:fuga_query'])
  assert.ok(findSharingRule(rt, { providerBotId: 'b', receiverBotId: 'a', dataKind: 'project', dataId: 'p7', action: 'summary_read' }))

  // removing the receiver Bot kills the rule as well
  delete rt.state.bots.a
  assert.equal(findSharingRule(rt, { providerBotId: 'b', receiverBotId: 'a', dataKind: 'project', dataId: 'p7', action: 'summary_read' }), undefined)
})

test('delegation chain: ordinary delegation cannot borrow another Bot permissions', () => {
  const rt = makeRt()
  setSelected(rt, 'a', [])
  setSelected(rt, 'b', ['dsh:tool:fuga_query'])
  setSelected(rt, 'c', ['dsh:tool:fuga_query'])
  // A has no tool, B has fuga_query. Plain A -> B must refuse.
  const refused = delegationAdmissionRefusal(rt, { agent: { id: 'dm-a' } }, rt.botOf('a'), rt.botOf('b'))
  assert.match(refused, /Ordinary delegation cannot pass/)
  // Same-permission delegation A -> A' is allowed (no rule needed).
  rt.state.bots.d = { id: 'd', name: 'Delta', sessionId: 'dm-d', dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] } }
  assert.equal(delegationAdmissionRefusal(rt, { agent: { id: 'dm-a' } }, rt.botOf('a'), rt.botOf('d')), undefined)
  // B -> C (both same tool) is allowed.
  rt.state.bots.c.dshAccess.selected = ['dsh:tool:fuga_query']
  assert.equal(delegationAdmissionRefusal(rt, { agent: { id: 'dm-b' } }, rt.botOf('b'), rt.botOf('c')), undefined)
})

test('delegation chain: A -> B -> C is checked at every hop and the effective set is the intersection', () => {
  const rt = makeRt({ selected: ['dsh:tool:fuga_query'] })
  setSelected(rt, 'b', ['dsh:tool:fuga_query'])
  setSelected(rt, 'c', ['dsh:tool:fuga_query', 'dsh:tool:other_tool'])
  const chain = ['a', 'b', 'c']
  assert.equal(chainCrossesPermissions(rt, chain), true)
  const effective = chainPermissionIntersection(rt, chain)
  assert.equal(effective.has('dsh:tool:other_tool'), false)
  assert.equal(effective.has('dsh:tool:fuga_query'), false)
  const db = {
    getWork: () => undefined,
    listCalls: () => [],
  }
  const check = delegationChainCheck(rt, db, { callerBotId: 'a', calleeBotId: 'c', parentWorkId: undefined })
  assert.equal(check.allowed, false)
  assert.match(check.reason, /Ordinary delegation cannot pass/)
})

test('delegation chain: a targeted sharing rule does not authorize arbitrary delegated work', () => {
  const rt = makeRt()
  setSelected(rt, 'b', ['dsh:tool:fuga_query'])
  setSelected(rt, 'c', ['dsh:tool:fuga_query'])
  const rule = {
    sourceId: 'dsh:tool:fuga_query', sourceIdentity: grantIdentity(rt, 'dsh:tool:fuga_query'),
    id: 'r1', providerBotId: 'b', receiverBotId: 'a', dataKind: 'project', dataId: 'p1',
    actions: ['summary_read'], state: 'active', createdAt: 1, updatedAt: 1,
  }
  rt.state.capabilities.sharingRules = [rule]
  const db = { getWork: () => undefined, listCalls: () => [] }
  const check = delegationChainCheck(rt, db, {
    callerBotId: 'a', calleeBotId: 'b', parentWorkId: undefined,
    sharing: { dataKind: 'project', dataId: 'p1', action: 'summary_read' },
  })
  assert.equal(check.allowed, false)
  // without the sharing scope proof the ordinary hop is refused
  assert.equal(delegationChainCheck(rt, db, { callerBotId: 'a', calleeBotId: 'b', parentWorkId: undefined }).allowed, false)
  // isolation: missing identity or shared own-chat session refuses cross-permission
  assert.equal(isolatedCallContext(rt, 'a', 'b'), true)
  assert.equal(isolatedCallContext(rt, 'a', 'unknown'), false)
  rt.chatOf = () => 'same-session'
  assert.equal(isolatedCallContext(rt, 'a', 'b'), false)
  assert.equal(delegationIsolationCheck({ isolated: false, crossPermission: true }).allowed, false)
  assert.equal(delegationIsolationCheck({ isolated: false, crossPermission: false }).allowed, true)
})

test('permission helpers: botPermissionSet reflects the effective selected tools', () => {
  const rt = makeRt()
  setSelected(rt, 'b', ['dsh:tool:fuga_query'])
  setSelected(rt, 'a', [])
  // b holds the verified grant; a holds none
  assert.equal(botPermissionSet(rt, 'b').has('dsh:tool:fuga_query'), true)
  assert.equal(botPermissionSet(rt, 'a').has('dsh:tool:fuga_query'), false)
  assert.equal(permissionsDiffer(rt, 'a', 'b'), true)
  assert.equal(permissionsDiffer(rt, 'b', 'b'), false)
  // a plain allow pattern is not an effective selected grant
  rt.state.bots.d = { id: 'd', name: 'Delta', sessionId: 'dm-d', dshAccess: { mode: 'restrict', skills: true, deny: [], allow: ['web_search'], selected: [] } }
  assert.equal(botPermissionSet(rt, 'd').has('dsh:tool:web_search'), false)
})

test('delegation chain: multi-hop A -> B -> C is refused when any hop crosses permissions', () => {
  const rt = makeRt()
  setSelected(rt, 'a', ['dsh:tool:fuga_query'])
  setSelected(rt, 'b', ['dsh:tool:fuga_query'])
  setSelected(rt, 'c', ['dsh:tool:fuga_query', 'dsh:tool:other_tool'])
  assert.equal(permissionsDiffer(rt, 'b', 'c'), true)
  // chain built from the DB: parent work of a child delegated by b; the root caller is a
  const db = {
    getWork: (id) => ({ wa: { workId: 'wa', parentWorkId: null }, wb: { workId: 'wb', parentWorkId: 'wa' }, wc: { workId: 'wc', parentWorkId: 'wb' } }[id]),
    listCalls: ({ childWorkId }) => ({
      wa: [{ childWorkId: 'wa', callerBotId: 'a', parentWorkId: null }],
      wb: [{ childWorkId: 'wb', callerBotId: 'a', parentWorkId: 'wa' }],
      wc: [{ childWorkId: 'wc', callerBotId: 'b', parentWorkId: 'wb' }],
    }[childWorkId] ?? []),
  }
  const check = delegationChainCheck(rt, db, { callerBotId: 'b', calleeBotId: 'c', parentWorkId: 'wb' })
  assert.equal(check.allowed, false)
  assert.deepEqual(check.chain, ['a', 'b', 'c'])
  // the same chain without the extra capability is allowed
  setSelected(rt, 'c', ['dsh:tool:fuga_query'])
  assert.equal(delegationChainCheck(rt, db, { callerBotId: 'b', calleeBotId: 'c', parentWorkId: 'wb' }).allowed, true)
})

test('canDeliverWorkResult: same-permission result passes; cross-permission work cannot self-certify a summary', () => {
  const rt = makeRt()
  setSelected(rt, 'b', ['dsh:tool:fuga_query'])
  setSelected(rt, 'a', [])
  const db = { getWork: () => undefined, listCalls: () => [] }
  const parent = { workId: 'wp', kind: 'task', originKind: 'bot' }
  const work = { workId: 'wc', kind: 'task', originKind: 'bot' }
  const call = { callId: 'c1', callerBotId: 'a', calleeBotId: 'b', parentWorkId: 'wp', meta: null }
  // cross-permission result without a verified scope is refused
  assert.equal(canDeliverWorkResult(rt, db, { call, parent, work }), false)
  // a rule alone does not cover an unspecified scope
  rt.state.capabilities.sharingRules = [{
    sourceId: 'dsh:tool:fuga_query', sourceIdentity: grantIdentity(rt, 'dsh:tool:fuga_query'),
    id: 'r1', providerBotId: 'b', receiverBotId: 'a', dataKind: 'project', dataId: 'p1',
    actions: ['summary_read'], state: 'active', createdAt: 1, updatedAt: 1,
  }]
  assert.equal(canDeliverWorkResult(rt, db, { call, parent, work }), false)
  // Caller-provided labels are not a trusted summary.
  const scoped = { ...call, meta: { sharing: { dataKind: 'project', dataId: 'p1', action: 'summary_read' } } }
  assert.equal(canDeliverWorkResult(rt, db, { call: scoped, parent, work, callMeta: scoped.meta }), false)
  // a different data scope is refused
  const other = { ...call, meta: { sharing: { dataKind: 'project', dataId: 'p2', action: 'summary_read' } } }
  assert.equal(canDeliverWorkResult(rt, db, { call: other, parent, work, callMeta: other.meta }), false)
  // revoking the rule flips the next delivery
  rt.state.capabilities.sharingRules[0].state = 'revoked'
  assert.equal(canDeliverWorkResult(rt, db, { call: scoped, parent, work, callMeta: scoped.meta }), false)
  // same-permission delegation passes regardless of scope
  setSelected(rt, 'a', ['dsh:tool:fuga_query'])
  assert.equal(canDeliverWorkResult(rt, db, { call, parent, work }), true)
})

test('only the bound provider tool can release a matching summary to the named private chat', async () => {
  const rt = makeRt()
  setSelected(rt, 'b', ['dsh:tool:fuga_query', 'dsh:tool:other_tool'])
  const scope = { providerBotId: 'b', dataKind: 'project', dataId: 'p7' }
  const body = { ...scope, receiverBotId: 'a', actions: ['summary_read'] }
  await assert.rejects(route(rt, 'sharing-rules-save', { ...body, sourceIdentity: 'stale' }), /verifiable/)
  const { rule } = await route(rt, 'sharing-rules-save', body)
  const read = () => readSharedSummary(rt, 'dm-a', scope)
  const capture = captureSharedSummary(rt, 'dm-b', 'fuga_query')
  assert.equal(captureSharedSummary(rt, 'dm-b', 'other_tool'), undefined)
  assert.equal(captureSharedSummary(rt, 'dm-c', 'fuga_query'), undefined)
  const summary = { dataKind: 'project', dataId: 'p7', summary: 'approved' }
  const publish = value => capture({ isError: false, value: { authorizedSummary: value, details: 'secret' } })
  publish({ ...summary, dataId: 'p8' })
  publish({ ...summary, files: ['secret'] })
  assert.throws(read, /No verified/)
  publish(summary)
  assert.equal(read(), 'approved')
  assert.throws(() => readSharedSummary(rt, 'dm-c', scope))
  assert.throws(() => readSharedSummary(rt, 'group', scope))
  setSelected(rt, 'b', ['dsh:tool:other_tool'])
  assert.throws(read)
  setSelected(rt, 'b', ['dsh:tool:fuga_query'])
  await route(rt, 'sharing-rules-revoke', { ruleId: rule.id })
  publish(summary)
  assert.throws(read)
})
