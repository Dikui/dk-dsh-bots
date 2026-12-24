// Issue 11 host policy unit tests: delegation-chain permission/isolation checks.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { grantIdentity } from '../src/host/grant-records.js'
import {
  botPermissionSet,
  canDeliverWorkResult,
  chainCrossesPermissions,
  chainPermissionIntersection,
  delegationAdmissionRefusal,
  delegationChainCheck,
  delegationIsolationCheck,
  isolatedCallContext,
  permissionsDiffer,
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
      ? [{ pluginId: 'test-plugin', tool: name, version: '1.0.0', scope: { resources: ['all'] } }]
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

test('delegation chain: write folder permission covers read folder permission and intersection keeps read', async () => {
  const { mkdtempSync, mkdirSync, realpathSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-folder-cov-')))
  const shared = join(base, 'shared')
  mkdirSync(shared, { recursive: true })
  try {
    const rt = makeRt()
    rt.isBotSession = sid => ['dm-a', 'dm-b'].includes(sid)
    rt.teamTools = [{ name: 'read' }]
    rt.state.sharedDirs = [{ path: shared, bots: ['a'], mode: 'write' }]
    rt.state.bots.a.workDir = shared
    rt.state.bots.b.workDir = shared
    rt.state.sharedDirs = [{ path: shared, bots: ['a'], mode: 'write' }, { path: shared, bots: ['b'], mode: 'read' }]
    const db = { getWork: () => undefined, listCalls: () => [] }
    // Give b only read access to a separate shared dir where a has write access.
    const rw = join(base, 'rw')
    mkdirSync(rw, { recursive: true })
    rt.state.sharedDirs = [
      { path: rw, bots: ['a'], mode: 'write' },
      { path: rw, bots: ['b'], mode: 'read' },
    ]
    const check = delegationChainCheck(rt, db, { callerBotId: 'a', calleeBotId: 'b', parentWorkId: undefined })
    assert.equal(check.allowed, true)
    assert.equal(check.effective.has(`folder:${rw}:read`), true)
    assert.equal(check.effective.has(`folder:${rw}:write`), false)
    assert.equal(chainCrossesPermissions(rt, ['b', 'a']), true)
    // Unverifiable folder emits unverifiable:folder:<id> and fails closed.
    rt.state.bots.b.workDir = join(base, 'missing-dir')
    const broken = delegationChainCheck(rt, db, { callerBotId: 'a', calleeBotId: 'b', parentWorkId: undefined })
    assert.equal(broken.allowed, false)
    assert.equal(botPermissionSet(rt, 'b').has('unverifiable:folder:b'), true)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
