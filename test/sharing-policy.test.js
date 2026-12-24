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

// Keeps selected IDs and grantRecords in sync for delegation tests.
function setSelected(rt, botId, ids) {
  const bot = rt.state.bots[botId]
  bot.dshAccess = { ...bot.dshAccess, selected: [...ids] }
  bot.grantRecords = ids.map(id => ({ id, kind: 'tool', identity: grantIdentity(rt, id) }))
}

test('delegation chain: cross-permission delegation is allowed; shared-chat or deleting hops are refused', () => {
  const rt = makeRt()
  setSelected(rt, 'a', [])
  setSelected(rt, 'b', ['dsh:tool:fuga_query'])
  setSelected(rt, 'c', ['dsh:tool:fuga_query'])
  // A has no tool, B has fuga_query. Cross-permission A -> B is allowed.
  assert.equal(delegationAdmissionRefusal(rt, { agent: { id: 'dm-a' } }, rt.botOf('a'), rt.botOf('b')), undefined)
  // Same-permission delegation A -> D is also allowed.
  rt.state.bots.d = { id: 'd', name: 'Delta', sessionId: 'dm-d', dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] } }
  assert.equal(delegationAdmissionRefusal(rt, { agent: { id: 'dm-a' } }, rt.botOf('a'), rt.botOf('d')), undefined)
  // B -> C (both same tool) is allowed.
  rt.state.bots.c.dshAccess.selected = ['dsh:tool:fuga_query']
  assert.equal(delegationAdmissionRefusal(rt, { agent: { id: 'dm-b' } }, rt.botOf('b'), rt.botOf('c')), undefined)
  // Deleting callee refuses delegation.
  rt.deletingBots = new Set(['b'])
  assert.match(delegationAdmissionRefusal(rt, { agent: { id: 'dm-a' } }, rt.botOf('a'), rt.botOf('b')), /could not be verified|not isolated/)
  rt.deletingBots.clear()
})

test('delegation chain: A -> B -> C allows cross-permission hops while keeping intersection metadata', () => {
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
  assert.equal(check.allowed, true)
  assert.deepEqual(check.chain, ['a', 'c'])
})

test('delegation chain: context isolation and external Main Bot guard apply regardless of sharing rules', () => {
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
  // Cross-permission delegation is allowed when isolated.
  assert.equal(delegationChainCheck(rt, db, { callerBotId: 'a', calleeBotId: 'b', parentWorkId: undefined }).allowed, true)
  // Isolation: missing identity or shared own-chat session refuses delegation.
  assert.equal(isolatedCallContext(rt, 'a', 'b'), true)
  assert.equal(isolatedCallContext(rt, 'a', 'unknown'), false)
  rt.chatOf = () => 'same-session'
  assert.equal(isolatedCallContext(rt, 'a', 'b'), false)
  assert.equal(delegationChainCheck(rt, db, { callerBotId: 'a', calleeBotId: 'b', parentWorkId: undefined }).allowed, false)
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

test('delegation chain: multi-hop A -> B -> C allows cross-permission hops and enforces external Main guard and fail-closed ancestry', () => {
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
  assert.equal(check.allowed, true)
  assert.deepEqual(check.chain, ['a', 'b', 'c'])
  // external chain targeting a Main Bot is refused
  rt.isMain = id => id === 'c'
  const extDenied = delegationChainCheck(rt, db, { callerBotId: 'b', calleeBotId: 'c', parentWorkId: 'wb', isExternal: true })
  assert.equal(extDenied.allowed, false)
  assert.match(extDenied.reason, /Main Bots/)
  // Ancestor with external sessionId/logicalAddress/externalRunId is treated as external (fail-closed)
  rt.externalOwners = new Set(['ext-sid-a'])
  const extSessionDb = {
    getWork: (id) => ({ wa: { workId: 'wa', sessionId: 'ext-sid-a', parentWorkId: null }, wb: { workId: 'wb', parentWorkId: 'wa' } }[id]),
    listCalls: ({ childWorkId }) => ({ wb: [{ childWorkId: 'wb', callerBotId: 'a', parentWorkId: 'wa' }] }[childWorkId] ?? []),
  }
  assert.equal(delegationChainCheck(rt, extSessionDb, { callerBotId: 'b', calleeBotId: 'c', parentWorkId: 'wb' }).allowed, false)
  const extAddrDb = {
    getWork: (id) => ({ wa: { workId: 'wa', logicalAddress: 'ext:thr-1', parentWorkId: null }, wb: { workId: 'wb', parentWorkId: 'wa' } }[id]),
    listCalls: ({ childWorkId }) => ({ wb: [{ childWorkId: 'wb', callerBotId: 'a', parentWorkId: 'wa' }] }[childWorkId] ?? []),
  }
  assert.equal(delegationChainCheck(rt, extAddrDb, { callerBotId: 'b', calleeBotId: 'c', parentWorkId: 'wb' }).allowed, false)
  const extRunDb = {
    getWork: (id) => ({ wa: { workId: 'wa', externalRunId: 'run-1', parentWorkId: null }, wb: { workId: 'wb', parentWorkId: 'wa' } }[id]),
    listCalls: ({ childWorkId }) => ({ wb: [{ childWorkId: 'wb', callerBotId: 'a', parentWorkId: 'wa' }] }[childWorkId] ?? []),
  }
  assert.equal(delegationChainCheck(rt, extRunDb, { callerBotId: 'b', calleeBotId: 'c', parentWorkId: 'wb' }).allowed, false)
  // Missing parent work or missing grandparent fails closed even without external flags.
  const emptyDb = { getWork: () => undefined, listCalls: () => [] }
  const missingParent = delegationChainCheck(rt, emptyDb, { callerBotId: 'a', calleeBotId: 'c', parentWorkId: 'missing' })
  assert.equal(missingParent.allowed, false)
  assert.match(missingParent.reason, /could not be verified/)
  const missingGrandparentDb = {
    getWork: (id) => (id === 'wb' ? { workId: 'wb', parentWorkId: 'wa-missing' } : undefined),
    listCalls: ({ childWorkId }) => (childWorkId === 'wb' ? [{ childWorkId: 'wb', callerBotId: 'a', parentWorkId: 'wa-missing' }] : []),
  }
  const missingGrandparent = delegationChainCheck(rt, missingGrandparentDb, { callerBotId: 'b', calleeBotId: 'c', parentWorkId: 'wb' })
  assert.equal(missingGrandparent.allowed, false)
  assert.match(missingGrandparent.reason, /could not be verified/)
})

test('canDeliverWorkResult: cross-permission result passes; sharing metadata, non-isolated chat, deleting Bot, and external Main guard refuse', () => {
  const rt = makeRt()
  setSelected(rt, 'b', ['dsh:tool:fuga_query'])
  setSelected(rt, 'a', [])
  const db = { getWork: () => undefined, listCalls: () => [] }
  const parent = { workId: 'wp', kind: 'task', originKind: 'bot' }
  const work = { workId: 'wc', kind: 'task', originKind: 'bot' }
  const call = { callId: 'c1', callerBotId: 'a', calleeBotId: 'b', parentWorkId: 'wp', meta: null }
  // cross-permission result without meta.sharing is allowed
  assert.equal(canDeliverWorkResult(rt, db, { call, parent, work }), true)
  // Caller-provided sharing metadata is still rejected.
  const scoped = { ...call, meta: { sharing: { dataKind: 'project', dataId: 'p1', action: 'summary_read' } } }
  assert.equal(canDeliverWorkResult(rt, db, { call: scoped, parent, work, callMeta: scoped.meta }), false)
  // deleting callee refuses delivery
  rt.deletingBots = new Set(['b'])
  assert.equal(canDeliverWorkResult(rt, db, { call, parent, work }), false)
  rt.deletingBots.clear()
  // non-isolated shared chat refuses delivery
  const origChatOf = rt.chatOf
  rt.chatOf = () => 'same-chat'
  assert.equal(canDeliverWorkResult(rt, db, { call, parent, work }), false)
  rt.chatOf = origChatOf
  // external result targeting a Main Bot is refused (via originKind or externalOwners/externalPastOwners)
  rt.isMain = id => id === 'b'
  assert.equal(canDeliverWorkResult(rt, db, { call, parent: { ...parent, originKind: 'external' }, work }), false)
  rt.externalPastOwners = new Set(['ext-past-1'])
  assert.equal(canDeliverWorkResult(rt, db, { call, parent: { ...parent, sessionId: 'ext-past-1' }, work }), false)
})

test('delegation chain: write folder permission covers read folder permission and intersection keeps read', async () => {
  const { mkdtempSync, mkdirSync, realpathSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-folder-cov-')))
  const shared = join(base, 'shared')
  mkdirSync(shared, { recursive: true })
  try {
    const rt = makeRt({ selected: [] })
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
    // Unverifiable folder still emits unverifiable:folder:<id>, while delegation itself is no longer subset-blocked.
    rt.state.bots.b.workDir = join(base, 'missing-dir')
    const afterMissing = delegationChainCheck(rt, db, { callerBotId: 'a', calleeBotId: 'b', parentWorkId: undefined })
    assert.equal(afterMissing.allowed, true)
    assert.equal(botPermissionSet(rt, 'b').has('unverifiable:folder:b'), true)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
