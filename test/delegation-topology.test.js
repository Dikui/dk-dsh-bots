// Phase 1 tests: two-tier cross-permission delegation, external Main Bot guard
// (including fail-closed ancestry & deliver_to="user" re-check), routing validation,
// rollback atomicity, channel forwarding, and store.js load normalization.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { grantIdentity } from '../src/host/grant-records.js'
import {
  canDeliverWorkResult,
  delegationAdmissionRefusal,
  delegationChainCheck,
  delegationPermissionCheck,
  delegationTopologyRefusal,
  workPermissionRefusal,
} from '../src/host/sharing-policy.js'
import { fakeContext } from './fake-ctx.js'

function makeUnitRt() {
  const bots = {
    entry: {
      id: 'entry',
      name: 'Entry',
      sessionId: 'dm-entry',
      externalAccess: true,
      dshAccess: { mode: 'restrict', skills: false, deny: [], allow: [], selected: [] },
    },
    asset: {
      id: 'asset',
      name: 'Asset',
      sessionId: 'dm-asset',
      dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:asset_put', 'dsh:tool:asset_get'] },
    },
    info: {
      id: 'info',
      name: 'Info',
      sessionId: 'dm-info',
      dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: ['dsh:tool:web_search'] },
    },
    main: {
      id: 'main',
      name: 'Main',
      sessionId: 'dm-main',
    },
  }
  const rt = {
    state: { bots, mainBotIds: ['main'], capabilities: { items: {} }, externalTools: [] },
    toolSources: name => (['asset_put', 'asset_get', 'web_search'].includes(name)
      ? [{ pluginId: 'test-plugin', tool: name, version: '1.0.0', scope: { resources: ['all'] } }]
      : []),
    botOf: id => bots[id],
    chatOf: id => bots[id]?.sessionId,
    isMain: id => id === 'main',
    deletingBots: new Set(),
    externalOwners: new Set(['ext-sess-1']),
    externalPastOwners: new Set(['ext-past-1']),
    workOf: () => undefined,
    resolveWorkForSession: () => undefined,
    coordDb: undefined,
  }
  bots.asset.grantRecords = ['dsh:tool:asset_put', 'dsh:tool:asset_get'].map(id => ({ id, kind: 'tool', identity: grantIdentity(rt, id) }))
  bots.info.grantRecords = ['dsh:tool:web_search'].map(id => ({ id, kind: 'tool', identity: grantIdentity(rt, id) }))
  return rt
}

function makeRealRuntime(t, initialState) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-topology-'))
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  if (initialState !== undefined) {
    writeFileSync(join(home, 'state.json'), JSON.stringify(initialState))
  }
  const ctx = fakeContext()
  let nextSid = 1
  let route
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return origRegister(options)
  }
  const sessionModels = new Map()
  const followups = []
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'p', name: 'P' }],
      listModels: async () => [{ id: 'm' }],
      resolveModelInfo: async () => ({ id: 'm', provider: 'p', supportsTools: true }),
    },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: workDir } : undefined),
      list: () => [{ id: 'w1', path: workDir }],
      resolveByPath: async () => undefined,
      create: async p => ({ id: 'w1', path: p }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s-${nextSid++}` }),
      resolveAgent: async sessionId => ({
        agent: {
          id: sessionId,
          session: { id: sessionId },
          model: { current: () => sessionModels.get(sessionId), select: m => sessionModels.set(sessionId, m) },
          inbox: { nextStep: [], nextTurn: [] },
          followup: (message, opts) => { followups.push({ sessionId, message, opts }) },
          inject: () => {},
        },
      }),
      selectModel: async () => {},
      prompt: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => true },
  })
  const rt = createRuntime(ctx, { home })
  if (rt.botModelServices?.llm) {
    Object.assign(rt.botModelServices.llm, ctx.llm, { resolveCallConfig: async r => r })
  }
  const callApi = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return { rt, home, workDir, callApi, ctx, followups }
}

test('two-tier cross-permission delegation: minimal entry Bot can delegate to higher-privilege specialist Bots', () => {
  const rt = makeUnitRt()
  const db = { getWork: () => undefined, listCalls: () => [] }
  assert.equal(delegationPermissionCheck(rt, { callerBotId: 'entry', calleeBotId: 'asset' }).allowed, true)
  assert.equal(delegationChainCheck(rt, db, { callerBotId: 'entry', calleeBotId: 'asset' }).allowed, true)
  assert.equal(delegationAdmissionRefusal(rt, { agent: { id: 'dm-entry' } }, rt.botOf('entry'), rt.botOf('asset')), undefined)

  const work = { workId: 'wc', botId: 'asset', kind: 'task', originKind: 'external' }
  const parent = { workId: 'wp', botId: 'entry', kind: 'task', originKind: 'external' }
  const call = { callId: 'c1', callerBotId: 'entry', calleeBotId: 'asset', parentWorkId: 'wp', childWorkId: 'wc', meta: null }
  const workDb = {
    getWork: id => ({ wp: parent, wc: work }[id]),
    listCalls: ({ childWorkId }) => (childWorkId === 'wc' ? [call] : []),
  }
  assert.equal(workPermissionRefusal(rt, workDb, work), undefined)
  assert.equal(canDeliverWorkResult(rt, workDb, { call, parent, work }), true)

  // call.meta.sharing is still rejected at execution and delivery time.
  const sharingCall = { ...call, meta: { sharing: { dataKind: 'project', dataId: 'p1', action: 'read' } } }
  const sharingDb = { getWork: workDb.getWork, listCalls: () => [sharingCall] }
  assert.match(workPermissionRefusal(rt, sharingDb, work), /Invalid ordinary delegation/)
  assert.equal(canDeliverWorkResult(rt, sharingDb, { call: sharingCall, parent, work }), false)
})

test('external Main Bot guard blocks direct, multi-hop, and malformed external ancestry (fail-closed)', () => {
  const rt = makeUnitRt()
  const db = { getWork: () => undefined, listCalls: () => [] }

  // Internal hop to Main Bot is allowed.
  assert.equal(delegationTopologyRefusal(rt, 'entry', 'main', { isExternal: false }), undefined)
  assert.equal(delegationChainCheck(rt, db, { callerBotId: 'entry', calleeBotId: 'main' }).allowed, true)

  // Explicit opts.isExternal.
  assert.match(delegationTopologyRefusal(rt, 'entry', 'main', { isExternal: true }), /Main Bots/)
  assert.equal(delegationPermissionCheck(rt, { callerBotId: 'entry', calleeBotId: 'main', isExternal: true }).allowed, false)
  assert.equal(delegationChainCheck(rt, db, { callerBotId: 'entry', calleeBotId: 'main', isExternal: true }).allowed, false)
  assert.match(delegationAdmissionRefusal(rt, { agent: { id: 'dm-entry' } }, rt.botOf('entry'), rt.botOf('main'), { isExternal: true }), /Main Bots/)

  // Session tracked in rt.externalOwners / rt.externalPastOwners.
  assert.match(delegationAdmissionRefusal(rt, { agent: { id: 'ext-sess-1' } }, rt.botOf('entry'), rt.botOf('main')), /Main Bots/)
  assert.equal(delegationPermissionCheck(rt, { callerBotId: 'entry', calleeBotId: 'main', sessionId: 'ext-sess-1' }).allowed, false)
  assert.equal(delegationPermissionCheck(rt, { callerBotId: 'entry', calleeBotId: 'main', sessionId: 'ext-past-1' }).allowed, false)

  // Malformed rows missing originKind='external' but carrying external sessionId / logicalAddress / externalRunId.
  const malformedChild = { workId: 'w-mal', botId: 'main', kind: 'task', originKind: 'bot', sessionId: 'ext-sess-1' }
  const malformedParent = { workId: 'w-par', botId: 'entry', kind: 'task', originKind: 'bot' }
  const malformedCall = { callId: 'cm', callerBotId: 'entry', calleeBotId: 'main', parentWorkId: 'w-par', childWorkId: 'w-mal', meta: null }
  const malformedDb = {
    getWork: id => ({ 'w-mal': malformedChild, 'w-par': malformedParent }[id]),
    listCalls: ({ childWorkId }) => (childWorkId === 'w-mal' ? [malformedCall] : []),
  }
  assert.match(workPermissionRefusal(rt, malformedDb, malformedChild), /Main Bots/)
  assert.equal(canDeliverWorkResult(rt, malformedDb, { call: malformedCall, parent: malformedParent, work: malformedChild }), false)

  // External child whose parent work row is missing fails closed.
  const orphanExtChild = { workId: 'w-orph', botId: 'asset', kind: 'task', originKind: 'external' }
  const orphanExtCall = { callId: 'co', callerBotId: 'entry', calleeBotId: 'asset', parentWorkId: 'w-missing', childWorkId: 'w-orph', meta: null }
  const orphanDb = {
    getWork: id => (id === 'w-orph' ? orphanExtChild : undefined),
    listCalls: ({ childWorkId }) => (childWorkId === 'w-orph' ? [orphanExtCall] : []),
  }
  assert.match(workPermissionRefusal(rt, orphanDb, orphanExtChild), /parent work could not be verified/)

  // Ancestor external work in multi-hop chain blocks Main Bot.
  const extParent = { workId: 'w-ext', botId: 'entry', kind: 'task', originKind: 'external' }
  const midWork = { workId: 'w-mid', botId: 'info', kind: 'task', originKind: 'bot', parentWorkId: 'w-ext' }
  const childMain = { workId: 'w-main', botId: 'main', kind: 'task', originKind: 'bot', parentWorkId: 'w-mid' }
  const call1 = { callId: 'c1', callerBotId: 'entry', calleeBotId: 'info', parentWorkId: 'w-ext', childWorkId: 'w-mid', meta: null }
  const call2 = { callId: 'c2', callerBotId: 'info', calleeBotId: 'main', parentWorkId: 'w-mid', childWorkId: 'w-main', meta: null }
  const chainDb = {
    getWork: id => ({ 'w-ext': extParent, 'w-mid': midWork, 'w-main': childMain }[id]),
    listCalls: ({ childWorkId }) => ({ 'w-mid': [call1], 'w-main': [call2] }[childWorkId] ?? []),
  }
  assert.equal(delegationChainCheck(rt, chainDb, { callerBotId: 'info', calleeBotId: 'main', parentWorkId: 'w-mid' }).allowed, false)
  assert.match(workPermissionRefusal(rt, chainDb, childMain), /Main Bots/)
  assert.equal(canDeliverWorkResult(rt, chainDb, { call: call2, parent: midWork, work: childMain }), false)

  // Deleting caller or callee fails isolation check.
  rt.deletingBots.add('entry')
  assert.equal(delegationChainCheck(rt, db, { callerBotId: 'entry', calleeBotId: 'asset' }).allowed, false)
})

test('roster: routing validation, mutability, rollback, channel create-bot, openWork, and deliver_to="user" re-check', async (t) => {
  const baseState = {
    version: 1,
    mainBotIds: ['main'],
    workspaceId: 'w1',
    bots: {
      main: { id: 'main', name: 'Main', role: 'Lead', sessionId: 'dm-main', createdAt: 1 },
      a: { id: 'a', name: 'Alpha', role: 'Entry', sessionId: 'dm-a', createdAt: 2 },
      b: { id: 'b', name: 'Bravo', role: 'Asset', sessionId: 'dm-b', createdAt: 3 },
      c: { id: 'c', name: 'Charlie', role: 'Info', sessionId: 'dm-c', createdAt: 4 },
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
  const { rt, callApi } = makeRealRuntime(t, baseState)
  await rt.load()

  // Validation errors.
  await assert.rejects(() => rt.updateBot('a', { routing: 'bad' }), /object or null/)
  await assert.rejects(() => rt.updateBot('a', { routing: { handles: 42 } }), /must be a string/)

  // Routing mutability: user, Main Bot, and self allowed; unrelated Bot rejected.
  const longText = `  ${'x'.repeat(350)}  `
  await rt.updateBot('a', { routing: { handles: longText, excludes: '   ' } }, 'main')
  assert.equal(rt.state.bots.a.routing.handles.length, 300)
  assert.equal(Object.hasOwn(rt.state.bots.a.routing, 'excludes'), false)
  await rt.updateBot('a', { routing: { handles: 'intake', excludes: 'deploy' } }, 'a')
  assert.deepEqual(rt.state.bots.a.routing, { handles: 'intake', excludes: 'deploy' })
  await assert.rejects(() => rt.updateBot('a', { routing: { handles: 'hijack' } }, 'b'), /Only the user, a Main Bot, or the Bot itself/)

  // Empty strings / null delete field.
  await rt.updateBot('a', { routing: { handles: ' ', excludes: '' } })
  assert.equal(Object.hasOwn(rt.state.bots.a, 'routing'), false)
  await rt.updateBot('a', { routing: { handles: 'keep' } })
  await rt.updateBot('a', { routing: null })
  assert.equal(Object.hasOwn(rt.state.bots.a, 'routing'), false)

  // Atomic rollback when save fails.
  await rt.updateBot('a', { routing: { handles: 'before' } })
  const origSave = rt.save
  rt.save = async () => { throw new Error('disk full') }
  await assert.rejects(() => rt.updateBot('a', { routing: { handles: 'after' } }), /disk full/)
  rt.save = origSave
  assert.deepEqual(rt.state.bots.a.routing, { handles: 'before' })

  // Real runtime openWork allows cross-permission hop and blocks external Main Bot hop.
  const extRoot = rt.coordDb.createWork({ botId: 'a', kind: 'task', originKind: 'external', externalRunId: 'run-1', title: 'ext root' }).work
  assert.throws(() => rt.openWork('To main', { from: 'a', to: 'main', parent: extRoot.workId }), /Main Bots/)
  rt.state.bots.b.capabilities = []
  const opened = rt.openWork('To specialist', { from: 'a', to: 'b', parent: extRoot.workId })
  assert.ok(opened.workId ?? opened.id)

  // Malformed external session with missing parent work refuses in createCall instead of falling back to foreground.
  rt.externalOwners.set('ext-live-sess', { botId: 'a', threadId: 't1', rootWorkId: extRoot.workId, callerId: 'u1', sessionEpoch: 0 })
  assert.throws(
    () => rt.createCall({ parentWorkId: 'missing-parent', callerBotId: 'a', calleeBotId: 'b', sessionId: 'ext-live-sess' }),
    /not found/,
  )

  // deliver_to="user" re-checks invariants after async attachLong before enqueueing.
  const origAttachLong = rt.attachLong
  rt.attachLong = async (text) => {
    rt.deletingBots.add('b')
    return { text }
  }
  const delegateTool = rt.teamTools.find(d => d.name === 'delegate_work')
  try {
    await assert.rejects(
      () => delegateTool.execute({ to: 'Bravo', goal: 'Say hi to user', deliver_to: 'user' }, { agent: { id: 'dm-a' } }),
      /Not sent:/,
    )
  } finally {
    rt.deletingBots.delete('b')
    rt.attachLong = origAttachLong
  }

  // Channel create-bot forwards routing; state serializer exposes it.
  const res = await callApi('create-bot', { name: 'Echo', routing: { handles: 'summaries' } })
  assert.equal(res.ok, true)
  assert.deepEqual(res.value.routing, { handles: 'summaries' })
  const stateRes = await callApi('state', {})
  assert.equal(stateRes.ok, true)
  const echoView = stateRes.value.bots.find(bot => bot.id === res.value.id)
  assert.deepEqual(echoView.routing, { handles: 'summaries' })
})

test('store.js load normalization sanitizes routing', async (t) => {
  const dirtyState = {
    version: 1,
    mainBotIds: [],
    workspaceId: 'w1',
    bots: {
      a: {
        id: 'a',
        name: 'Alpha',
        sessionId: 'dm-a',
        createdAt: 1,
        routing: { handles: `  ${'h'.repeat(320)}  `, excludes: '   ', extra: 'drop-me' },
      },
      b: {
        id: 'b',
        name: 'Bravo',
        sessionId: 'dm-b',
        createdAt: 2,
        routing: { handles: '  ', excludes: 42 },
      },
      c: {
        id: 'c',
        name: 'Charlie',
        sessionId: 'dm-c',
        createdAt: 3,
        routing: ['bad'],
      },
      dead: null,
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
  const { rt } = makeRealRuntime(t, dirtyState)
  await rt.load()

  assert.deepEqual(rt.state.bots.a.routing, { handles: 'h'.repeat(300) })
  assert.equal(Object.hasOwn(rt.state.bots.b, 'routing'), false)
  assert.equal(Object.hasOwn(rt.state.bots.c, 'routing'), false)
  assert.equal(Object.hasOwn(rt.state.bots, 'dead'), false)
})

test('foreground inbox: mixed batch acks refused seq and dispatches valid row; refuse-only yields idle; conflict requeues; merged revise keeps provenance and is re-checked', async (t) => {
  const baseState = {
    version: 1,
    mainBotIds: ['main'],
    workspaceId: 'w1',
    bots: {
      main: { id: 'main', name: 'Main', role: 'Lead', sessionId: 'dm-main', createdAt: 1 },
      a: { id: 'a', name: 'Alpha', role: 'Entry', sessionId: 'dm-a', createdAt: 2 },
      b: { id: 'b', name: 'Bravo', role: 'Asset', sessionId: 'dm-b', createdAt: 3 },
      c: { id: 'c', name: 'Charlie', role: 'Info', sessionId: 'dm-c', createdAt: 4 },
      d: { id: 'd', name: 'Delta', role: 'Ops', sessionId: 'dm-d', createdAt: 5 },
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
  const { rt, followups } = makeRealRuntime(t, baseState)
  await rt.load()

  // (a) Mixed batch on fg:b: refused seq 1 (non-isolated a -> b with pairExchange) + valid seq 2 from live Bot c.
  const fgB = rt.ensureForegroundWorkForBot('b')
  await rt.recordPairExchange({ id: 'refused-ex', from: 'a', to: 'b', role: 'request', text: 'refused-text', delivered: false })
  const blockedMsg = rt.coordDb.receiveMessage({
    workId: fgB.workId,
    kind: 'request',
    senderBotId: 'a',
    payload: {
      role: 'request',
      fromId: 'a',
      text: 'blocked task payload',
      pairExchange: { id: 'refused-ex', from: 'a', to: 'b' },
    },
    bodyPreview: 'blocked task payload',
    wake: true,
  }).message
  const liveMsg = rt.coordDb.receiveMessage({
    workId: fgB.workId,
    kind: 'request',
    senderBotId: 'c',
    payload: {
      role: 'request',
      fromId: 'c',
      text: 'live task payload',
      pairExchange: { id: 'live-ex', from: 'c', to: 'b' },
    },
    bodyPreview: 'live task payload',
    wake: true,
  }).message
  const origChatOf = rt.chatOf
  rt.chatOf = id => (id === 'a' ? origChatOf('b') : origChatOf(id))
  try {
    await rt.kickScheduler({ workId: fgB.workId })
  } finally {
    rt.chatOf = origChatOf
  }
  const fgBBlockedRow = rt.coordDb.listInbox(fgB.workId, { includeNotes: true }).find(m => m.seq === blockedMsg.seq)
  assert.notEqual(fgBBlockedRow?.readAt, null, 'refused seq must be acked immediately')
  assert.equal(fgBBlockedRow?.archived, true, 'refused seq must be durably archived')
  assert.ok(fgBBlockedRow?.payload?.deliveryRefused, 'refused seq must record deliveryRefused')
  assert.equal(fgBBlockedRow?.payload?.pairExchange, undefined, 'refused seq must strip pairExchange metadata')
  const bFollowups = followups.filter(f => f.sessionId === 'dm-b')
  assert.equal(bFollowups.length, 1)
  const bText = JSON.stringify(bFollowups[0].message)
  assert.match(bText, /live task payload/)
  assert.doesNotMatch(bText, /blocked task payload/)
  // Mock agent.followup does not emit turn/user-message, so only the valid row remains unread in-flight.
  assert.deepEqual(
    rt.coordDb.listInbox(fgB.workId, { unreadOnly: true }).map(m => m.payload?.fromId),
    ['c'],
  )
  // Post-turn reconciliation through seq 2 must never resurrect the refused pair exchange.
  rt.markWorkDeliveredPairs(fgB.workId, liveMsg.seq, 'dm-b')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(rt.exchangesOf('a', 'b'), [])

  // (b) Refuse-only batch on fg:c returns idle with 0 unread, then next valid message wakes cleanly.
  const fgC = rt.ensureForegroundWorkForBot('c')
  rt.coordDb.receiveMessage({
    workId: fgC.workId,
    kind: 'request',
    senderBotId: 'ghost',
    payload: { role: 'request', fromId: 'ghost', text: 'only blocked' },
    bodyPreview: 'only blocked',
    wake: true,
  })
  await assert.rejects(
    () => rt.kickScheduler({ workId: fgC.workId, throwOnError: true }),
    /could not be verified|denied/,
  )
  assert.equal(rt.coordDb.getWork(fgC.workId).status, 'idle')
  assert.equal(rt.coordDb.listInbox(fgC.workId, { unreadOnly: true }).length, 0)
  rt.coordDb.receiveMessage({
    workId: fgC.workId,
    kind: 'request',
    senderBotId: 'a',
    payload: { role: 'request', fromId: 'a', text: 'valid after refuse' },
    bodyPreview: 'valid after refuse',
    wake: true,
  })
  await rt.kickScheduler({ workId: fgC.workId })
  const cFollowups = followups.filter(f => f.sessionId === 'dm-c')
  assert.equal(cFollowups.length, 1)
  assert.match(JSON.stringify(cFollowups[0].message), /valid after refuse/)

  // (c) Concurrent arrival during yieldWork with releaseOnConflict: true releases claim & requeues.
  const fgA = rt.ensureForegroundWorkForBot('a')
  rt.coordDb.receiveMessage({
    workId: fgA.workId,
    kind: 'request',
    senderBotId: 'ghost',
    payload: { role: 'request', fromId: 'ghost', text: 'first' },
    bodyPreview: 'first',
    wake: true,
  })
  const claim = rt.coordDb.claimReady({ workId: fgA.workId })
  rt.coordDb.receiveMessage({
    workId: fgA.workId,
    kind: 'request',
    senderBotId: 'b',
    payload: { role: 'request', fromId: 'b', text: 'concurrent live' },
    bodyPreview: 'concurrent live',
    wake: true,
  })
  const yielded = rt.coordDb.yieldWork({
    workId: fgA.workId,
    claimToken: claim.claimToken,
    nextStatus: 'idle',
    expectedRevision: claim.claimedRevision,
    expectedInboxSeq: claim.claimedInboxSeq,
    releaseOnConflict: true,
  })
  assert.equal(yielded.yielded, false)
  assert.equal(yielded.requeued, true)
  const fgAAfter = rt.coordDb.getWork(fgA.workId)
  assert.equal(fgAAfter.status, 'queued')
  assert.equal(fgAAfter.claimToken, null)

  // (d) Merged foreground revise preserves provenance (fromId/fromSessionId) and is re-checked after sender removal.
  const fgD = rt.ensureForegroundWorkForBot('d')
  const basePayload = {
    role: 'request',
    audience: 'user',
    fromId: 'a',
    fromName: 'Alpha',
    fromSessionId: 'dm-a',
    isExternal: false,
    toId: 'd',
    source: { senderName: 'Alpha', audience: 'user' },
  }
  rt.admitUserDelegation({
    callerBotId: 'a',
    calleeBotId: 'd',
    title: 'Prepare release summary',
    dedupKey: 'revise-test-1',
    senderAddress: 'foreground:a',
    senderBotId: 'a',
    senderName: 'Alpha',
    text: 'Prepare release summary',
    bodyPreview: 'Prepare release summary',
    payload: basePayload,
    fgWorkId: fgD.workId,
  })
  assert.throws(
    () => rt.admitUserDelegation({
      callerBotId: 'a',
      calleeBotId: 'd',
      title: 'Prepare release summary',
      dedupKey: 'revise-test-2',
      senderAddress: 'foreground:a',
      senderBotId: 'a',
      senderName: 'Alpha',
      text: 'Prepare release summary with metrics',
      bodyPreview: 'Prepare release summary with metrics',
      payload: basePayload,
      fgWorkId: fgD.workId,
    }),
    err => err?.code === 'coordination/duplicate_goal' && err?.details?.merged === true,
  )
  const dRows = rt.coordDb.listInbox(fgD.workId, { includeNotes: true })
  const reviseRow = dRows.find(m => m.kind === 'revise')
  assert.ok(reviseRow, 'second matching admission should merge as revise')
  assert.equal(reviseRow.payload?.fromId, 'a')
  assert.equal(reviseRow.payload?.fromSessionId, 'dm-a')
  rt.deletingBots.add('a')
  try {
    await assert.rejects(
      () => rt.kickScheduler({ workId: fgD.workId, throwOnError: true }),
      /could not be verified|not isolated|denied/,
    )
  } finally {
    rt.deletingBots.delete('a')
  }
  assert.equal(rt.coordDb.listInbox(fgD.workId, { unreadOnly: true }).length, 0)
  assert.equal(followups.filter(f => f.sessionId === 'dm-d').length, 0)
  assert.equal(rt.coordDb.getWork(fgD.workId).status, 'idle')
})

test('external delegate_work and createCall fail closed without target sessionId and never fall back to foreground', async (t) => {
  const baseState = {
    version: 1,
    mainBotIds: ['main'],
    workspaceId: 'w1',
    bots: {
      main: { id: 'main', name: 'Main', role: 'Lead', sessionId: 'dm-main', createdAt: 1 },
      a: { id: 'a', name: 'Alpha', role: 'Entry', sessionId: 'dm-a', externalAccess: true, createdAt: 2 },
      b: { id: 'b', name: 'Bravo', role: 'Asset', sessionId: 'dm-b', createdAt: 3 },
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
  const { rt } = makeRealRuntime(t, baseState)
  await rt.load()
  const fgA = rt.ensureForegroundWorkForBot('a')
  const delegateTool = rt.teamTools.find(d => d.name === 'delegate_work')

  rt.externalOwners.set('ext-live-sess', {
    botId: 'a',
    threadId: 't1',
    rootWorkId: 'missing-ext-root',
    callerId: 'u1',
    sessionEpoch: 0,
  })
  // Direct createCall without target sessionId still detects external caller context and fails closed.
  assert.throws(
    () => rt.createCall({
      parentWorkId: 'missing-parent',
      callerBotId: 'a',
      calleeBotId: 'b',
      callerSessionId: 'ext-live-sess',
      isExternal: true,
    }),
    /not found/,
  )
  assert.throws(
    () => rt.createCall({
      callerBotId: 'a',
      calleeBotId: 'b',
      callerSessionId: 'ext-live-sess',
      isExternal: true,
    }),
    /External parent work is required/,
  )

  // Production delegate_work path with missing external parent refuses without creating any child work.
  await assert.rejects(
    () => delegateTool.execute({ to: 'Bravo', goal: 'subtask no parent' }, { agent: { id: 'ext-live-sess' } }),
    /Not sent:/,
  )
  assert.equal(rt.coordDb.listWorks({ limit: null }).filter(w => w.botId === 'b' && w.kind !== 'foreground').length, 0)

  // Live external root whose row disappears during attachLong refuses without falling back to fg:a.
  const extRoot = rt.coordDb.createWork({
    botId: 'a',
    kind: 'task',
    originKind: 'external',
    logicalAddress: 'ext:t1',
    sessionId: 'ext-live-sess',
    externalRunId: 'run-ext-1',
    title: 'ext root',
  }).work
  rt.externalOwners.set('ext-live-sess', {
    botId: 'a',
    threadId: 't1',
    rootWorkId: extRoot.workId,
    callerId: 'u1',
    sessionEpoch: 0,
  })
  const origAttachLong = rt.attachLong
  const origGetWork = rt.coordDb.getWork
  let hideExtRoot = false
  rt.coordDb.getWork = (id) => (hideExtRoot && id === extRoot.workId ? undefined : origGetWork(id))
  rt.attachLong = async (text) => {
    hideExtRoot = true
    return { text }
  }
  try {
    await assert.rejects(
      () => delegateTool.execute({ to: 'Bravo', goal: 'subtask vanished parent' }, { agent: { id: 'ext-live-sess' } }),
      /Not sent:/,
    )
  } finally {
    rt.attachLong = origAttachLong
    rt.coordDb.getWork = origGetWork
  }
  assert.equal(rt.coordDb.listWorks({ limit: null }).filter(w => w.botId === 'b' && w.kind !== 'foreground').length, 0)
  assert.equal(rt.coordDb.listCalls({ parentWorkId: fgA.workId }).length, 0)

  // Valid live external root dispatches through delegate_work preserving external origin and rootWorkId.
  await delegateTool.execute({ to: 'Bravo', goal: 'valid ext subtask' }, { agent: { id: 'ext-live-sess' } })
  const childWorks = rt.coordDb.listWorks({ limit: null }).filter(w => w.botId === 'b' && w.kind === 'task')
  assert.equal(childWorks.length, 1)
  assert.equal(childWorks[0].originKind, 'external')
  assert.equal(childWorks[0].rootWorkId, extRoot.workId)
})

test('workPermissionRefusal checks work.botId, call.parentWorkId, and parent.botId', () => {
  const rt = makeUnitRt()
  const parent = { workId: 'wp', botId: 'entry', kind: 'task', originKind: 'bot' }
  const child = { workId: 'wc', botId: 'asset', kind: 'task', originKind: 'bot' }
  const call = { callId: 'c1', callerBotId: 'entry', calleeBotId: 'asset', parentWorkId: 'wp', childWorkId: 'wc', meta: null }

  const wrongCalleeDb = {
    getWork: id => ({ wp: parent, wc: child }[id]),
    listCalls: () => [{ ...call, calleeBotId: 'info' }],
  }
  assert.match(workPermissionRefusal(rt, wrongCalleeDb, child), /Invalid ordinary delegation/)

  const missingParentDb = {
    getWork: id => (id === 'wc' ? child : undefined),
    listCalls: () => [call],
  }
  assert.match(workPermissionRefusal(rt, missingParentDb, child), /parent work could not be verified/)

  const wrongParentOwnerDb = {
    getWork: id => ({ wp: { ...parent, botId: 'info' }, wc: child }[id]),
    listCalls: () => [call],
  }
  assert.match(workPermissionRefusal(rt, wrongParentOwnerDb, child), /Invalid ordinary delegation/)

  // No-open-call child with non-external parent and external grandparent must still reject Main Bot.
  const extGrandparentDb = {
    listCalls: () => [],
    getWork: id => ({
      p: { workId: 'p', botId: 'info', kind: 'task', originKind: 'bot', parentWorkId: 'root' },
      root: { workId: 'root', botId: 'entry', kind: 'task', originKind: 'external' },
    }[id]),
  }
  assert.match(
    workPermissionRefusal(rt, extGrandparentDb, { workId: 'w', kind: 'task', botId: 'main', parentWorkId: 'p', originKind: 'bot' }),
    /Main Bots/,
  )

  // No-open-call cross-Bot delegated task child is refused instead of silently allowed.
  const orphanCrossBotDb = {
    listCalls: () => [],
    getWork: id => ({
      p: { workId: 'p', botId: 'entry', kind: 'task', originKind: 'bot' },
    }[id]),
  }
  assert.match(
    workPermissionRefusal(rt, orphanCrossBotDb, { workId: 'w', kind: 'task', botId: 'asset', parentWorkId: 'p', originKind: 'bot' }),
    /call record could not be verified/,
  )
})
