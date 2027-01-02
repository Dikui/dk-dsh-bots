import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { install as installInbox } from '../src/host/inbox.js'
import { install as installApprovals } from '../src/host/approvals.js'
import { install as installExtraFolders } from '../src/host/extra-folders.js'
import { bumpBotSessionEpochs, describeBot } from '../src/host/bot-access-policy.js'
import { BUILTIN_PACKS } from '../src/host/builtin-packs.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'

// The 16 edge-admin-* gateway administration routes and the controller method each must reach.
// Keep this table in sync with EDGE_ADMIN_ROUTES in src/host/channel.js.
const EDGE_ADMIN_ROUTES = [
  ['edge-admin-status', 'status'],
  ['edge-admin-config-update', 'configUpdate'],
  ['edge-admin-users-list', 'usersList'],
  ['edge-admin-user-save', 'userSave'],
  ['edge-admin-user-toggle', 'userToggle'],
  ['edge-admin-tokens-list', 'tokensList'],
  ['edge-admin-token-create', 'tokenCreate'],
  ['edge-admin-token-revoke', 'tokenRevoke'],
  ['edge-admin-grants-list', 'grantsList'],
  ['edge-admin-grant-set', 'grantSet'],
  ['edge-admin-connect-info', 'connectInfo'],
  ['edge-admin-threads-list', 'threadsList'],
  ['edge-admin-run-cancel', 'runCancel'],
  ['edge-admin-access-requests-list', 'accessRequestsList'],
  ['edge-admin-access-request-approve', 'accessRequestApprove'],
  ['edge-admin-access-request-deny', 'accessRequestDeny'],
]

function makeBaseRuntime(home, ctx, stateOverrides = {}) {
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['main'],
    bots: {
      main: { id: 'main', name: 'Main', role: 'Lead', instructions: '', sessionId: 'main', createdAt: 1 },
      alpha: { id: 'alpha', name: 'Alpha', role: 'Research', instructions: 'help', sessionId: 'alpha', externalAccess: true, createdAt: 2 },
      beta: { id: 'beta', name: 'Beta', role: 'Code', instructions: 'code', sessionId: 'beta', externalAccess: false, createdAt: 3 },
      gamma: { id: 'gamma', name: 'Gamma', role: 'Review', instructions: 'review', sessionId: 'gamma', externalAccess: false, createdAt: 4 },
    },
    rooms: {
      r1: { id: 'r1', name: 'TeamRoom', members: ['main', 'alpha', 'beta'], sessions: { alpha: 'rm-alpha' }, createdAt: 1 },
    },
    ...stateOverrides,
  }))
  return createRuntime(ctx, { home, memory: false })
}

test('roster enforces externalAccess invariants, duplicateBot resets flag, serial lock prevents stale overwrite, and gate closes before cancel', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ext-roster-'))
  const ctx = fakeContext()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const rt = makeBaseRuntime(home, ctx)
  await rt.load()
  rt.createManagedSession = async () => ({ sessionId: `ses-copy-${Math.random().toString(36).slice(2, 8)}` })
  rt.resolveAgent = async sid => ({ id: sid, session: { id: sid, header: {} } })
  rt.resolveLiveAgent = async () => undefined
  rt.defaultBotModel = async () => undefined
  ctx.sessionTitle = { rename: async () => {} }
  ctx.workspaceRegistry = {
    resolveByPath: async () => undefined,
    archiveSession: async () => {},
  }

  // Reject main / isMain true with externalAccess: true
  await assert.rejects(() => rt.createBot({ name: 'Bad1', main: true, externalAccess: true }), /Main Bot/i)
  await assert.rejects(() => rt.createBot({ name: 'Bad2', isMain: true, externalAccess: true }), /Main Bot/i)
  await assert.rejects(() => rt.updateBot('main', { externalAccess: true }), /Main Bot/i)

  // duplicateBot forces externalAccess=false
  const copy = await rt.duplicateBot('alpha')
  assert.equal(copy.externalAccess, false)

  // Closing externalAccess cancels root external runs only (not sub works)
  const cancels = []
  const events = []
  const fakeDb = {
    readonly: false,
    isClosed: () => false,
    transaction: fn => fn(),
    listWorks: () => [],
    listCalls: () => [],
    listWaits: () => [],
    listExternalWorksByBot: () => [
      { workId: 'w_root_1', originKind: 'external', externalRunId: 'run_1', rootWorkId: 'w_root_1' },
      { workId: 'w_sub_1', originKind: 'external', externalRunId: null, rootWorkId: 'w_other_root' },
    ],
    getWork: id => (id === 'w_other_root' ? { workId: 'w_other_root', externalRunId: 'run_other' } : undefined),
  }
  rt.existingCoordDb = () => fakeDb
  rt.cancelExternalRun = async (args) => {
    events.push({ event: 'cancel', gateClosed: rt.botOf('alpha').externalAccess === false })
    cancels.push(args)
  }
  const origSave = rt.save
  rt.save = async (...args) => {
    events.push({ event: 'save', externalAccess: rt.botOf('alpha').externalAccess })
    return origSave(...args)
  }
  await rt.updateBot('alpha', { externalAccess: false })
  assert.deepEqual(cancels, [{ runId: 'run_1', rootWorkId: 'w_root_1', reason: 'External access was turned off for Alpha.' }])
  assert.equal(events[0].event, 'save')
  assert.equal(events[0].externalAccess, false)
  assert.equal(events[1].event, 'cancel')
  assert.equal(events[1].gateClosed, true)

  // setMain is locked for the singleton Chief and leaves alpha unchanged.
  cancels.length = 0
  await rt.updateBot('alpha', { externalAccess: true })
  await assert.rejects(() => rt.setMain('alpha', true), /single locked Chief/)
  assert.equal(rt.botOf('alpha').externalAccess, true)
  assert.equal(rt.isMain('alpha'), false)
  assert.deepEqual(cancels, [])

  // deleteBot closes participation gate FIRST, cancels ALL participating works, and cleans externalSessions/owners
  rt.state.externalSessions ??= {}
  rt.externalOwners ??= new Map()
  rt.externalPastOwners ??= new Map()
  rt.state.externalSessions['thr-beta-del'] = {
    threadId: 'thr-beta-del',
    botId: 'beta',
    callerId: 'alice',
    threadKey: 'default',
    role: 'root',
    rootWorkId: 'w_other_root',
    sessionId: 'ses-beta-ext-cur',
    sessionEpoch: 1,
    segments: [{ sessionId: 'ses-beta-ext-old', endedAt: 1 }],
    createdAt: 1,
    updatedAt: 2,
  }
  rt.externalOwners.set('ses-beta-ext-cur', { threadId: 'thr-beta-del', botId: 'beta', role: 'root', rootWorkId: 'w_other_root', sessionEpoch: 1 })
  rt.externalPastOwners.set('ses-beta-ext-old', { threadId: 'thr-beta-del', botId: 'beta', role: 'root', rootWorkId: 'w_other_root' })
  cancels.length = 0
  await rt.deleteBot('beta')
  assert.deepEqual(cancels.map(c => c.rootWorkId).sort(), ['w_other_root', 'w_root_1'])
  assert.equal(rt.state.externalSessions['thr-beta-del'], undefined)
  assert.equal(rt.externalOwners.has('ses-beta-ext-cur'), false)
  assert.equal(rt.externalPastOwners.has('ses-beta-ext-old'), false)

  // External update_bot never writes foreground notes
  const delivered = []
  rt.deliver = async (msg) => { delivered.push(msg) }
  rt.externalOwners ??= new Map()
  rt.state.externalSessions ??= {}
  rt.state.externalSessions['thr-upd'] = { threadId: 'thr-upd', botId: 'gamma', callerId: 'alice', threadKey: 'default', role: 'root', rootWorkId: 'w1', sessionId: 'ses-ext-upd', sessionEpoch: 1, segments: [], createdAt: 1, updatedAt: 1 }
  rt.externalOwners.set('ses-ext-upd', { threadId: 'thr-upd', botId: 'gamma', role: 'root', rootWorkId: 'w1', sessionEpoch: 1 })
  await rt.updateBot('gamma', { role: 'New Role' }, 'gamma', 'ses-ext-upd')
  assert.equal(delivered.length, 0)

  // Conditional rollback does not clobber concurrent unrelated field edits
  rt.save = async () => {
    rt.botOf('gamma').instructions = 'concurrent-edit'
    throw new Error('disk full')
  }
  await assert.rejects(() => rt.updateBot('gamma', { role: 'ShouldRollback' }), /disk full/)
  assert.equal(rt.botOf('gamma').instructions, 'concurrent-edit')
  rt.save = origSave
})

test('approvals, inbox, extra-folders, and bot-access-policy isolate external root & sub ownership', async () => {
  const listeners = new Map()
  const ctx = {
    on: (ev, fn) => { listeners.set(ev, fn); return () => listeners.delete(ev) },
    effect: () => {},
    emit: () => {},
    get: () => undefined,
  }
  const waits = new Map()
  const fakeDb = {
    readonly: false,
    isClosed: () => false,
    getWork: id => ({
      w_root: { workId: 'w_root', botId: 'alpha', status: 'running', originKind: 'external', externalRunId: 'run-1', meta: { callerName: 'Alice' } },
      w_sub: { workId: 'w_sub', botId: 'beta', status: 'running', originKind: 'external', externalRunId: null, rootWorkId: 'w_root' },
    })[id],
    getWorkBySessionId: sid => ({
      'ses-root': { workId: 'w_root', botId: 'alpha', status: 'running', originKind: 'external', externalRunId: 'run-1', meta: { callerName: 'Alice' } },
      'ses-sub': { workId: 'w_sub', botId: 'beta', status: 'running', originKind: 'external', externalRunId: null, rootWorkId: 'w_root' },
    })[sid],
    addWait: (w) => { waits.set(w.waitId, { ...w, status: 'open', createdAt: 1 }) },
    listWaits: ({ kind, status }) => [
      ...[...waits.values()].filter(w => (!kind || w.kind === kind) && (!status || w.status === status)),
      { waitId: 'wt_cfg_1', workId: 'w_root', kind: 'approval', targetId: 'config_proposal:p1', status: 'open', meta: { kind: 'config_proposal', botId: 'alpha' }, createdAt: 2 },
    ],
    resolveWait: ({ waitId, status }) => {
      const w = waits.get(waitId)
      if (w) w.status = status
      return { wait: w, workWoken: false }
    },
    ackInboxSeq: () => {},
    transaction: fn => fn(),
    evaluateExternalRootTransition: () => ({ changed: true, snapshot: { runId: 'run-1', status: 'waiting_approval' } }),
    getForegroundWork: () => { throw new Error('must never bind foreground work for external session') },
    ensureForegroundWork: () => { throw new Error('must never ensure foreground work for external session') },
  }
  const bumped = []
  const emittedRuns = []
  const rt = {
    ctx,
    state: {
      bots: {
        alpha: { id: 'alpha', name: 'Alpha', extraDirs: [] },
        beta: { id: 'beta', name: 'Beta', extraDirs: [] },
      },
      rooms: {},
      externalSessions: {
        thr1: { threadId: 'thr1', botId: 'alpha', callerId: 'alice', threadKey: 'default', sessionId: 'ses-root', sessionEpoch: 2 },
        'sub:w_sub': { threadId: 'sub:w_sub', botId: 'beta', callerId: 'alice', threadKey: 'sub:w_sub', role: 'sub', rootWorkId: 'w_root', sessionId: 'ses-sub', sessionEpoch: 1 },
      },
    },
    externalOwners: new Map([
      ['ses-root', { threadId: 'thr1', botId: 'alpha', callerId: 'alice', threadKey: 'default', role: 'root', rootWorkId: 'w_root', sessionEpoch: 2 }],
      ['ses-sub', { threadId: 'sub:w_sub', botId: 'beta', callerId: 'alice', threadKey: 'sub:w_sub', role: 'sub', rootWorkId: 'w_root', sessionEpoch: 1 }],
    ]),
    externalPastOwners: new Map([
      ['ses-old', { threadId: 'thr1', botId: 'alpha', role: 'root', rootWorkId: 'w_root' }],
    ]),
    liveExternalSessionIds: botId => [...rt.externalOwners.entries()].filter(([, v]) => !botId || v.botId === botId).map(([k]) => k),
    groupOwners: new Map(),
    taskOwners: new Map(),
    chatOwners: new Map([['chat-alpha', 'alpha'], ['chat-beta', 'beta']]),
    pastOwners: new Map(),
    chatOf: id => `chat-${id}`,
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    existingCoordDb: () => fakeDb,
    coordDb: fakeDb,
    readOnly: () => undefined,
    load: async () => {},
    save: async () => {},
    isFolder: async () => true,
    real: async p => p,
    guarded: async () => false,
    cleanWorkDir: async p => p,
    teamFolder: () => undefined,
    emitExternalRunChanged: snap => emittedRuns.push(snap),
    contextRuntime: { bumpEpoch: (sid, reason) => bumped.push([sid, reason]) },
  }
  installExtraFolders(rt)
  installApprovals(rt)
  installInbox(rt)

  // bumpBotSessionEpochs includes liveExternalSessionIds
  bumpBotSessionEpochs(rt, ['alpha'], 'test-reason')
  assert.ok(bumped.some(([sid]) => sid === 'ses-root'))

  // Approval from hidden sub-Bot uses hidden-session card path, keeps botId='beta', attaches externalContext, never forges taskId
  let nextCalled = false
  const approvalHandler = listeners.get('approval/request')
  const approvalPromise = approvalHandler(
    { agent: { id: 'ses-sub', session: { id: 'ses-sub' } }, toolName: 'bash', callId: 'c1', reason: 'run test' },
    () => { nextCalled = true; return Promise.resolve('unavailable') },
  )
  await new Promise(r => setImmediate(r))
  assert.equal(nextCalled, false, 'external approval must use hidden-session card path')
  const [liveApproval] = rt.approvalsView()
  assert.equal(liveApproval.botId, 'beta')
  assert.equal(liveApproval.taskId, undefined)
  assert.deepEqual(liveApproval.externalContext, {
    runId: 'run-1',
    rootWorkId: 'w_root',
    rootBotId: 'alpha',
    callerName: 'Alice',
    threadId: 'sub:w_sub',
    threadKey: 'sub:w_sub',
    isSubDelegation: true,
    subBotName: 'Beta',
  })
  assert.ok(emittedRuns.length >= 1)

  // Inbox attributes external sub-Bot approval strictly to the executing sub-Bot while keeping approval.id unchanged
  const inboxView = rt.inboxView()
  const apprInbox = inboxView.items.find(item => item.kind === 'approval')
  assert.equal(apprInbox.ref, liveApproval.id)
  assert.equal(apprInbox.botId, 'beta')
  assert.equal(apprInbox.externalContext.subBotName, 'Beta')

  // Answer settles single Promise without extra inbox wake
  rt.answerApproval(liveApproval.id, 'allow')
  assert.equal(await approvalPromise, 'allowed-once')

  // Read-only approvals view excludes meta.kind === 'config_proposal'
  rt.readOnly = () => 'secondary window'
  const roApprovals = rt.approvalsView()
  assert.equal(roApprovals.some(a => a.id === 'p1' || a.tool === ''), false)
  rt.readOnly = () => undefined

  // extra-folders rejects retired past segment and epoch mismatch
  await assert.rejects(() => rt.prepareGrantExtraDirs({ botId: 'alpha', dirs: ['/tmp/dir'], sessionId: 'ses-old' }))
  await assert.rejects(() => rt.prepareGrantExtraDirs({ botId: 'alpha', dirs: ['/tmp/dir'], sessionId: 'ses-root', externalThreadId: 'thr1', externalEpoch: 1 }))
  const prepared = await rt.prepareGrantExtraDirs({ botId: 'alpha', dirs: ['/tmp/dir'], sessionId: 'ses-root', externalThreadId: 'thr1', externalEpoch: 2 })
  assert.equal(prepared.verifySync(), true)
})

test('channel blocks direct sendUser on external SIDs, excludes external from readOnlyTasks, and applies config proposals without deadlock', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ext-chan-'))
  const workFolder = mkdtempSync(join(tmpdir(), 'ext-chan-work-'))
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    rmSync(workFolder, { recursive: true, force: true, maxRetries: 5 })
  })
  const rt = makeBaseRuntime(home, ctx)
  await rt.load()
  rt.createManagedSession = async () => ({ sessionId: `ses-copy-${Math.random().toString(36).slice(2, 8)}` })
  rt.resolveAgent = async sid => ({ id: sid, session: { id: sid, header: {} } })
  rt.resolveLiveAgent = async () => undefined
  rt.defaultBotModel = async () => undefined
  ctx.sessionTitle = { rename: async () => {} }
  ctx.workspaceRegistry = {
    resolveByPath: async () => undefined,
    archiveSession: async () => {},
  }
  rt.externalOwners ??= new Map()
  rt.externalPastOwners ??= new Map()
  rt.state.externalSessions = {
    thr1: { threadId: 'thr1', botId: 'alpha', callerId: 'alice', threadKey: 'default', role: 'root', rootWorkId: 'w_ext_1', sessionId: 'ses-ext-cur', sessionEpoch: 2, segments: [{ sessionId: 'ses-ext-old' }], createdAt: 1, updatedAt: 1 },
    'sub:w_sub': { threadId: 'sub:w_sub', botId: 'beta', callerId: 'alice', threadKey: 'sub:w_sub', role: 'sub', rootWorkId: 'w_ext_1', sessionId: 'ses-ext-sub', sessionEpoch: 1, segments: [], createdAt: 1, updatedAt: 1 },
  }
  rt.externalOwners.set('ses-ext-cur', { threadId: 'thr1', botId: 'alpha', role: 'root', rootWorkId: 'w_ext_1', sessionEpoch: 2 })
  rt.externalOwners.set('ses-ext-sub', { threadId: 'sub:w_sub', botId: 'beta', role: 'sub', rootWorkId: 'w_ext_1', sessionEpoch: 1 })
  rt.externalPastOwners.set('ses-ext-old', { threadId: 'thr1', botId: 'alpha', role: 'root', rootWorkId: 'w_ext_1' })

  // Live state exposes root externalThreads and sessionOwners (excluding sub-sessions from externalThreads)
  const liveState = await rt.channelCall('state', {}, undefined, { requestOrigin: 'http://dsh.internal', localDesktop: true })
  assert.equal(liveState.ok, true)
  assert.deepEqual(liveState.value.externalThreads.map(tr => tr.threadId), ['thr1'])
  assert.deepEqual(liveState.value.sessionOwners['ses-ext-cur'], { kind: 'external-thread', botId: 'alpha', threadId: 'thr1' })
  assert.deepEqual(liveState.value.sessionOwners['ses-ext-old'], { kind: 'external-thread', botId: 'alpha', threadId: 'thr1' })
  assert.deepEqual(liveState.value.sessionOwners['ses-ext-sub'], { kind: 'bot', botId: 'beta' })

  // Derived UI status translates raw coordDb 'waiting' into 'delegating' / 'needs_input'
  let mockWaitKind = 'call'
  const origExisting = rt.existingCoordDb
  rt.existingCoordDb = () => ({
    readonly: false,
    isClosed: () => false,
    getWork: id => (id === 'w_ext_1' ? { workId: id, botId: 'alpha', status: 'waiting', updatedAt: 10 } : undefined),
    listWorks: () => [],
    listWaits: () => (mockWaitKind ? [{ workId: 'w_ext_1', kind: mockWaitKind, status: 'open' }] : []),
  })
  const delegatingState = await rt.channelCall('state', {}, undefined, { requestOrigin: 'http://dsh.internal', localDesktop: true })
  assert.equal(delegatingState.ok, true, JSON.stringify(delegatingState.error))
  assert.equal(delegatingState.value.externalThreads[0].status, 'delegating')
  mockWaitKind = 'user_question'
  const inputState = await rt.channelCall('state', {}, undefined, { requestOrigin: 'http://dsh.internal', localDesktop: true })
  assert.equal(inputState.ok, true, JSON.stringify(inputState.error))
  assert.equal(inputState.value.externalThreads[0].status, 'needs_input')
  rt.existingCoordDb = origExisting

  // Generic send / sendUser reject external current, past, sub SIDs and ext: addresses
  for (const target of ['ses-ext-cur', 'ses-ext-old', 'ses-ext-sub', 'ext:thr1']) {
    const res = await rt.channelCall('send', { sessionId: target, text: 'hi' })
    assert.equal(res.ok, false, `channel send must reject ${target}`)
    assert.equal(res.error?.code, 'bot/refused')
    await assert.rejects(() => rt.sendUser({ sessionId: target, content: [{ type: 'text', text: 'hi' }] }), { code: 'bot/refused' })
  }

  // Config proposal cancel wins before durable commit + no Bot lock self-deadlock
  const delivered = []
  const waits = new Map([
    ['wt_cfg_p_cancel', { waitId: 'wt_cfg_p_cancel', workId: 'w_ext_1', kind: 'approval', targetId: 'config_proposal:p_cancel', status: 'open', meta: { kind: 'config_proposal', proposalId: 'p_cancel' } }],
    ['wt_cfg_p_ok', { waitId: 'wt_cfg_p_ok', workId: 'w_ext_1', kind: 'approval', targetId: 'config_proposal:p_ok', status: 'open', meta: { kind: 'config_proposal', proposalId: 'p_ok' } }],
  ])
  let stopping = true
  const db = {
    readonly: false,
    isClosed: () => false,
    getWork: id => ({ workId: id, status: stopping ? 'stopping' : 'waiting', originKind: 'external' }),
    isExternalRootStoppingOrTerminal: () => stopping,
    listWaits: ({ targetId }) => [...waits.values()].filter(w => w.targetId === targetId),
    getWait: id => waits.get(id),
    updateWaitMeta: (id, meta) => { if (waits.has(id)) waits.get(id).meta = meta },
    resolveWait: ({ waitId, status, inboxMessage }) => {
      const w = waits.get(waitId)
      if (w) w.status = status
      if (inboxMessage) delivered.push(inboxMessage)
      return { wait: w, workWoken: Boolean(inboxMessage) }
    },
    evaluateExternalRootTransition: () => ({ changed: false }),
    transaction: fn => fn(),
  }
  rt.existingCoordDb = () => db
  rt.coordDb = db
  rt.deliver = async (msg) => { delivered.push({ foreground: msg }) }
  rt.state.configProposals = {
    alpha: [
      {
        id: 'p_cancel', botId: 'alpha', requestedBy: 'alpha', sessionId: 'ses-ext-cur',
        sessionEpoch: 2, rootWorkId: 'w_ext_1', workId: 'w_ext_1', threadId: 'thr1', logicalAddress: 'ext:thr1',
        changes: [{ key: 'workDir', before: null, after: workFolder }],
        status: 'pending', createdAt: 1,
      },
      {
        id: 'p_ok', botId: 'alpha', requestedBy: 'alpha', sessionId: 'ses-ext-cur',
        sessionEpoch: 2, rootWorkId: 'w_ext_1', workId: 'w_ext_1', threadId: 'thr1', logicalAddress: 'ext:thr1',
        changes: [{ key: 'extraDirs', before: [], after: [workFolder] }],
        status: 'pending', createdAt: 2,
      },
    ],
  }
  const cancelledRes = await rt.channelCall('bot-config-proposal-answer', { id: 'p_cancel', approve: true })
  assert.equal(cancelledRes.ok, true)
  assert.equal(cancelledRes.value.cancelled, true)
  assert.equal(rt.botOf('alpha').workDir, undefined, 'cancel must win before durable commit')
  assert.equal(waits.get('wt_cfg_p_cancel').status, 'cancelled')

  // Non-stopping approval runs updateBotUnlocked inside withBotLock without self-deadlock and never hits foreground
  stopping = false
  const okRes = await rt.channelCall('bot-config-proposal-answer', { id: 'p_ok', approve: true })
  assert.equal(okRes.ok, true, JSON.stringify(okRes.error))
  assert.equal(okRes.value.applied, true)
  assert.deepEqual(rt.botOf('alpha').extraDirs, [realpathSync(workFolder)])
  assert.equal(waits.get('wt_cfg_p_ok').status, 'resolved')
  assert.equal(delivered.some(item => item.foreground !== undefined), false, 'external proposal must never fall back to foregroundAddress')
  assert.equal(delivered.some(item => item.dedupKey === 'config_proposal:p_ok'), true)

  // Already-committed replay settles without re-applying
  rt.botOf('alpha').extraDirs = []
  rt.state.configProposals.alpha[1].applyProgress = 'applied'
  const replay = await rt.channelCall('bot-config-proposal-answer', { id: 'p_ok', approve: true })
  assert.equal(replay.ok, true)
  assert.equal(replay.value.alreadySettled, true)
  assert.deepEqual(rt.botOf('alpha').extraDirs, [], 'already committed proposal must never re-apply')

  // Secret scope verification uses secretsView().scope ('all' | string[]), and mismatch marks needs_verification without reverting
  const secretState = [{ name: 'TOK_OK', scope: [] }, { name: 'TOK_UNKNOWN', scope: [] }]
  let secretRevertCalls = 0
  rt.secretsView = () => secretState.map(item => ({ ...item, scope: Array.isArray(item.scope) ? [...item.scope] : item.scope }))
  rt.secretStoreStatus = () => ({ locked: false })
  rt.applySecretScopeChanges = async (botId, { grant }) => {
    for (const name of grant) {
      if (name === 'TOK_OK') secretState.find(s => s.name === name).scope = [botId]
      // Intentionally leave TOK_UNKNOWN unchanged to test unknown-state protection
    }
    return { appliedChanges: grant.map(name => ({ name })), tombstoneAdditions: [] }
  }
  rt.revertSecretScopeChanges = async () => { secretRevertCalls += 1 }
  waits.set('wt_cfg_p_sec_ok', { waitId: 'wt_cfg_p_sec_ok', workId: 'w_ext_1', kind: 'approval', targetId: 'config_proposal:p_sec_ok', status: 'open', meta: { kind: 'config_proposal', proposalId: 'p_sec_ok' } })
  waits.set('wt_cfg_p_sec_unk', { waitId: 'wt_cfg_p_sec_unk', workId: 'w_ext_1', kind: 'approval', targetId: 'config_proposal:p_sec_unk', status: 'open', meta: { kind: 'config_proposal', proposalId: 'p_sec_unk' } })
  rt.state.configProposals.alpha.push(
    {
      id: 'p_sec_ok', botId: 'alpha', requestedBy: 'alpha', sessionId: 'ses-ext-cur',
      sessionEpoch: 2, rootWorkId: 'w_ext_1', workId: 'w_ext_1', threadId: 'thr1', logicalAddress: 'ext:thr1',
      changes: [{ key: 'secrets', before: { TOK_OK: 'denied' }, after: { TOK_OK: 'allowed' } }],
      status: 'pending', createdAt: 3,
    },
    {
      id: 'p_sec_unk', botId: 'alpha', requestedBy: 'alpha', sessionId: 'ses-ext-cur',
      sessionEpoch: 2, rootWorkId: 'w_ext_1', workId: 'w_ext_1', threadId: 'thr1', logicalAddress: 'ext:thr1',
      changes: [{ key: 'secrets', before: { TOK_UNKNOWN: 'denied' }, after: { TOK_UNKNOWN: 'allowed' } }],
      status: 'pending', createdAt: 4,
    },
  )
  const secOkRes = await rt.channelCall('bot-config-proposal-answer', { id: 'p_sec_ok', approve: true })
  assert.equal(secOkRes.ok, true, JSON.stringify(secOkRes.error))
  assert.equal(secOkRes.value.applied, true)
  const secUnkRes = await rt.channelCall('bot-config-proposal-answer', { id: 'p_sec_unk', approve: true })
  assert.equal(secUnkRes.ok, false)
  assert.equal(secUnkRes.error?.message?.includes('manual desktop verification'), true)
  assert.equal(rt.state.configProposals.alpha.find(p => p.id === 'p_sec_unk').applyProgress, 'needs_verification')
  assert.equal(secretRevertCalls, 0, 'unverified secret state must never blindly revert')

  // Read-only state view excludes originKind === 'external' from bot tasks
  const origReadOnly = rt.readOnly
  const roDb = {
    readonly: true,
    isClosed: () => false,
    listWorks: ({ botId, kind, activeOnly } = {}) => {
      if (kind === 'task' && botId === 'alpha') {
        return [
          { workId: 'task:ext1', botId: 'alpha', kind: 'task', apiRunId: null, originKind: 'external', status: 'running', title: 'Secret Ext Task', createdAt: 1, updatedAt: 1 },
          { workId: 'task:desk1', botId: 'alpha', kind: 'task', apiRunId: null, originKind: 'bot', status: 'running', title: 'Desktop Task', createdAt: 2, updatedAt: 2 },
        ]
      }
      if (activeOnly) return []
      return []
    },
    listWaits: () => [],
  }
  rt.existingCoordDb = () => roDb
  rt.readOnly = () => 'secondary window'
  rt.prepareStateCatalog = async () => {}
  rt.loadSecrets = async () => {}
  const roState = await rt.channelCall('state', {})
  rt.readOnly = origReadOnly
  const alphaView = roState.value?.bots?.find(b => b.id === 'alpha')
  assert.ok(alphaView)
  assert.equal((alphaView.tasks ?? []).some(task => task.id === 'ext1'), false, 'read-only task projection must exclude external works')
  assert.equal((alphaView.tasks ?? []).some(task => task.id === 'desk1'), true)
})

test('external tools enforce root isolation, forbid group/Main Bot delegation, and isolate read_own_chat/read_group_chat', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ext-tools-'))
  const ctx = fakeContext()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const rt = makeBaseRuntime(home, ctx)
  await rt.load()
  rt.createManagedSession = async () => ({ sessionId: `ses-copy-${Math.random().toString(36).slice(2, 8)}` })
  rt.resolveAgent = async sid => ({ id: sid, session: { id: sid, header: {} } })
  rt.resolveLiveAgent = async () => undefined
  rt.defaultBotModel = async () => undefined
  ctx.sessionTitle = { rename: async () => {} }
  ctx.workspaceRegistry = {
    resolveByPath: async () => undefined,
    archiveSession: async () => {},
  }
  rt.externalOwners ??= new Map()
  rt.externalPastOwners ??= new Map()
  rt.state.externalSessions = {
    thrA: { threadId: 'thrA', botId: 'alpha', callerId: 'alice', threadKey: 'a', role: 'root', rootWorkId: 'w_root_A', sessionId: 'ses-A', sessionEpoch: 1, segments: [], createdAt: 1, updatedAt: 1 },
    thrB: { threadId: 'thrB', botId: 'alpha', callerId: 'bob', threadKey: 'b', role: 'root', rootWorkId: 'w_root_B', sessionId: 'ses-B', sessionEpoch: 1, segments: [], createdAt: 1, updatedAt: 1 },
    'sub:w_child_B': { threadId: 'sub:w_child_B', botId: 'beta', callerId: 'bob', threadKey: 'sub:w_child_B', role: 'sub', rootWorkId: 'w_root_B', sessionId: 'ses-sub-B', sessionEpoch: 1, segments: [], createdAt: 1, updatedAt: 1 },
  }
  rt.externalOwners.set('ses-A', { threadId: 'thrA', botId: 'alpha', callerId: 'alice', threadKey: 'a', role: 'root', rootWorkId: 'w_root_A', sessionEpoch: 1 })
  rt.externalOwners.set('ses-B', { threadId: 'thrB', botId: 'alpha', callerId: 'bob', threadKey: 'b', role: 'root', rootWorkId: 'w_root_B', sessionEpoch: 1 })
  rt.externalOwners.set('ses-sub-B', { threadId: 'sub:w_child_B', botId: 'beta', callerId: 'bob', threadKey: 'sub:w_child_B', role: 'sub', rootWorkId: 'w_root_B', sessionEpoch: 1 })
  rt.externalPastOwners.set('ses-old-A', { threadId: 'thrA', botId: 'alpha', role: 'root', rootWorkId: 'w_root_A' })

  const works = new Map([
    ['w_root_A', { workId: 'w_root_A', botId: 'alpha', kind: 'task', logicalAddress: 'ext:thrA', status: 'running', originKind: 'external', externalRunId: 'run-A', sessionId: 'ses-A', meta: { callerId: 'alice' } }],
    ['w_root_B', { workId: 'w_root_B', botId: 'alpha', kind: 'task', logicalAddress: 'ext:thrB', status: 'waiting', originKind: 'external', externalRunId: 'run-B', sessionId: 'ses-B', meta: { callerId: 'bob' } }],
    ['w_child_B', { workId: 'w_child_B', workRef: 'W9', botId: 'beta', kind: 'task', logicalAddress: 'ext:sub:w_child_B', status: 'waiting', parentWorkId: 'w_root_B', originKind: 'external', externalRunId: null, rootWorkId: 'w_root_B', sessionId: 'ses-sub-B', meta: { rootWorkId: 'w_root_B', externalRole: 'sub' } }],
  ])
  const calls = [
    { callId: 'c_B', parentWorkId: 'w_root_B', childWorkId: 'w_child_B', callerBotId: 'alpha', calleeBotId: 'beta', status: 'open', rootWorkId: 'w_root_B' },
  ]
  const waits = [
    { waitId: 'wt_ask_B', workId: 'w_child_B', kind: 'ask', targetId: 'ask:B', targetWorkId: 'w_root_B', status: 'open' },
  ]
  const fakeDb = {
    readonly: false,
    isClosed: () => false,
    getWork: id => works.get(id),
    getWorkBySessionId: sid => [...works.values()].find(w => w.sessionId === sid),
    listWorks: ({ botId, activeOnly } = {}) => [...works.values()].filter(w => (!botId || w.botId === botId) && (!activeOnly || !['done', 'failed', 'stopped'].includes(w.status))),
    listCalls: ({ childWorkId, status } = {}) => calls.filter(c => (!childWorkId || c.childWorkId === childWorkId) && (!status || c.status === status)),
    listWaits: ({ workId, kind, status } = {}) => waits.filter(w => (!workId || w.workId === workId) && (!kind || w.kind === kind) && (!status || w.status === status)),
    getCall: id => calls.find(c => c.callId === id),
    addWait: (w) => {
      waits.push({ ...w, status: 'open' })
      return {
        wait: { ...w, status: 'open' },
        created: true,
        ...(w.kind === 'user_question' ? { snapshot: { runId: 'run-A', rootWorkId: w.workId, status: 'needs_input', stateVersion: 9 } } : {}),
      }
    },
    resolveWait: ({ waitId, status }) => {
      const w = waits.find(item => item.waitId === waitId)
      if (w) w.status = status
      return { wait: w, workWoken: false }
    },
    isExternalRootStoppingOrTerminal: id => ['stopping', 'done', 'failed', 'stopped'].includes(works.get(id)?.status),
    createWork: (spec) => { works.set(spec.workId, spec); return { work: spec } },
    createCall: (spec) => { calls.push({ ...spec, status: 'open' }); return { call: spec, childWork: works.get(spec.childWorkId) } },
    rebindSession: (id, sid) => { if (works.has(id)) works.get(id).sessionId = sid },
    evaluateExternalRootTransition: () => ({ changed: false }),
    transaction: fn => fn(),
  }
  rt.coordDb = fakeDb
  rt.existingCoordDb = () => fakeDb
  rt.kickScheduler = async () => {}
  rt.createSession = async () => 'ses-sub-A'

  const tool = name => rt.teamTools.find(t => t.name === name)
  const execA = { agent: { id: 'ses-A', session: { id: 'ses-A' } }, callId: 'call-A' }
  const execSub = { agent: { id: 'ses-sub-B', session: { id: 'ses-sub-B' } }, callId: 'call-sub' }

  // post_to_group & read_group_chat refused from external sessions
  assert.match(await tool('post_to_group').execute({ group: 'TeamRoom', message: 'hi', report_back: true }, execA), /External sessions cannot post/)
  assert.match(await tool('read_group_chat').execute({ group: 'TeamRoom' }, execA), /External sessions cannot read group/)
  assert.match(await tool('read_group_chat').execute({ group: 'TeamRoom' }, execSub), /External sessions cannot read group/)

  // read_own_chat forbids group/task for external sessions
  assert.match(await tool('read_own_chat').execute({ group: 'TeamRoom' }, execA), /cannot query group chats or background tasks/)
  assert.match(await tool('read_own_chat').execute({ task: 't1' }, execA), /cannot query group chats or background tasks/)

  // delegate_work strictly forbids Main Bot AND deliver_to='user'
  await assert.rejects(() => tool('delegate_work').execute({ to: 'Main', goal: 'do something' }, execA), /Main Bot/)
  await assert.rejects(() => tool('delegate_work').execute({ to: 'Beta', goal: 'do something', deliver_to: 'user' }, execA), /deliver_to="user"/)

  // delegate_work allows ordinary Bot with externalAccess=false and keeps externalRunId=null
  const createdMsg = await tool('delegate_work').execute({ to: 'Beta', goal: 'research item' }, execA)
  assert.match(createdMsg, /Delegated/)
  const subWork = [...works.values()].find(w => w.parentWorkId === 'w_root_A')
  assert.ok(subWork)
  assert.equal(subWork.originKind, 'external')
  assert.equal(subWork.externalRunId, null)
  assert.equal(subWork.rootWorkId, 'w_root_A')

  // Cross-root answer_work & cancel_work rejected
  await assert.rejects(() => tool('answer_work').execute({ work_id: 'w_child_B', answer: 'cross' }, execA), /does not belong to this external run/)
  await assert.rejects(() => tool('cancel_work').execute({ target: 'w_child_B' }, execA), /not a direct child/)

  // ask_user on external root never writes state.questions, keeps at most 1 open question per rootWorkId,
  // and emits external.run.changed even when addWait already updated externalSnapshotSig (evaluate returns changed: false).
  const askEvents = []
  let inboxChangedCount = 0
  const offAsk = rt.onExternalRunChanged?.(snap => askEvents.push(snap))
  const origInboxChanged = rt.inboxChanged
  rt.inboxChanged = () => { inboxChangedCount += 1; origInboxChanged?.() }
  fakeDb.evaluateExternalRootTransition = () => ({ changed: false })
  await tool('ask_user').execute({ question: 'Q1?', options: [{ label: 'Yes' }, { label: 'No' }] }, execA)
  await tool('ask_user').execute({ question: 'Q2?', options: [{ label: 'A' }, { label: 'B' }] }, execA)
  offAsk?.()
  rt.inboxChanged = origInboxChanged
  assert.equal(rt.state.questions['ses-A'], undefined)
  const openQs = waits.filter(w => w.workId === 'w_root_A' && w.kind === 'user_question' && w.status === 'open')
  assert.equal(openQs.length, 1)
  assert.equal(openQs[0].meta.question, 'Q2?')
  assert.equal(askEvents.length, 2, 'ask_user must emit external.run.changed for each created user_question wait')
  assert.equal(askEvents[0].status, 'needs_input')
  assert.equal(inboxChangedCount, 2, 'ask_user must ping inboxChanged immediately')

  // sub session cannot call ask_user or propose_bot_config directly
  assert.match(await tool('ask_user').execute({ question: 'Q?', options: [{ label: 'Yes' }] }, execSub), /Sub-delegated external sessions/)
  assert.match(await tool('propose_bot_config').execute({ reason: 'x', changes: { workDir: home } }, execSub), /Sub-delegated external sessions/)
})

// MCP gateway administration: DSH Owner manages through the authenticated channel.
// The exact Fetch callback runs only after the Owner check, so tests invoke the
// captured route callback directly as an already-authenticated Owner. `channelCall`
// itself must still refuse management even when the caller claims
// `localDesktop: true`; that refusal is the remaining boundary for MCP customer
// credentials, which never reach the Owner admission path.
test('edge-admin maps every gateway route to its controller method, forwards payloads, and reports uninstalled or read-only reasons', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ext-edge-map-'))
  const ctx = fakeContext()
  let route
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    if (options.path === '/api/bot') route = options
    return origRegister(options)
  }
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const rt = makeBaseRuntime(home, ctx)
  await rt.load()
  assert.ok(route, 'expected the /api/bot Fetch route to be registered')

  // Positive cases call the exact Fetch handler with a loopback Owner request.
  const callOwnerFetch = async (endpoint, payload = {}) => {
    const res = await route.fetch(new Request('http://dsh.internal/api/bot', {
      method: 'POST',
      headers: { host: '127.0.0.1:7000', origin: 'http://127.0.0.1:7000', 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload }),
    }))
    return { status: res.status, body: await res.json() }
  }

  const registered = rt.channelRoutes().map(r => r.endpoint).filter(name => name.startsWith('edge-admin-'))
  assert.deepEqual(registered.sort(), EDGE_ADMIN_ROUTES.map(([name]) => name).sort())

  // Each of the 16 routes reaches its own controller method with the payload intact.
  const calls = []
  const controller = {}
  for (const [, methodName] of EDGE_ADMIN_ROUTES) {
    controller[methodName] = async (body) => {
      calls.push({ methodName, body })
      return { ok: true, methodName }
    }
  }
  rt.edgeAdminController = controller
  for (const [endpoint, methodName] of EDGE_ADMIN_ROUTES) {
    const body = { endpoint }
    const { status, body: grid } = await callOwnerFetch(endpoint, body)
    assert.equal(status, 200, endpoint)
    assert.equal(grid.ok, true, `${endpoint}: ${JSON.stringify(grid.error)}`)
    assert.deepEqual(grid.value, { ok: true, methodName })
    assert.deepEqual(calls.at(-1), { methodName, body })
  }
  assert.equal(calls.length, EDGE_ADMIN_ROUTES.length)

  // Gateway not installed: honest reason, never a permission error.
  rt.edgeAdminController = undefined
  for (const [endpoint] of EDGE_ADMIN_ROUTES) {
    const { status, body: grid } = await callOwnerFetch(endpoint)
    assert.equal(status, 200, endpoint)
    assert.equal(grid.ok, true, endpoint)
    assert.deepEqual(grid.value, { available: false, reason: 'edge-gateway-unavailable' }, endpoint)
    assert.equal(grid.error, undefined, endpoint)
  }

  // Host read-only: the real read-only reason, not a permission error.
  rt.edgeAdminController = controller
  rt.readOnly = () => 'Secondary window'
  for (const [endpoint] of EDGE_ADMIN_ROUTES) {
    const { status, body: grid } = await callOwnerFetch(endpoint)
    assert.equal(status, 200, endpoint)
    assert.equal(grid.ok, true, endpoint)
    assert.deepEqual(grid.value, { available: false, reason: 'Secondary window' }, endpoint)
    assert.equal(grid.error, undefined, endpoint)
  }

  // Write lease loss and a concurrent read-only refusal become `{ available: false, reason }`.
  rt.readOnly = () => undefined
  const base = controller
  rt.edgeAdminController = {
    ...base,
    status: async () => { throw Object.assign(new Error('lost'), { code: 'ELOCKLOST' }) },
    tokenRevoke: async () => { throw Object.assign(new Error('Team is read-only'), { code: 'bot/read-only' }) },
  }
  const lostRes = await callOwnerFetch('edge-admin-status')
  assert.equal(lostRes.body.ok, true)
  assert.deepEqual(lostRes.body.value, { available: false, reason: 'lost' })
  const roRefusal = await callOwnerFetch('edge-admin-token-revoke', { tokenId: 't1' })
  assert.equal(roRefusal.body.ok, true)
  assert.deepEqual(roRefusal.body.value, { available: false, reason: 'Team is read-only' })

  // MCP customer credential cannot reach management: channelCall refuses every
  // route without the Owner-authenticated Fetch callback, even with a forged localDesktop flag.
  let controllerTouched = false
  rt.edgeAdminController = Object.fromEntries(EDGE_ADMIN_ROUTES.map(([, methodName]) => [methodName, async () => {
    controllerTouched = true
    return { ok: true }
  }]))
  const forgedMetas = [
    undefined,
    false,
    true,
    {},
    { remote: true, localDesktop: true },
    { localDesktop: true },
    { requestOrigin: 'http://dsh.internal', localDesktop: true },
    { requestOrigin: 'http://dsh.internal', localDesktop: true, authorization: 'Bearer dke_live_customer_token' },
  ]
  for (const [endpoint] of EDGE_ADMIN_ROUTES) {
    for (const meta of forgedMetas) {
      const res = await rt.channelCall(endpoint, {}, undefined, meta)
      assert.equal(res.ok, false, `${endpoint} meta=${JSON.stringify(meta)}`)
      assert.equal(res.error?.code, 'bot/refused', endpoint)
    }
  }
  assert.equal(controllerTouched, false, 'refused management calls must never reach the gateway controller')
})

test('external needs_input appears in live externalQuestions + inbox.items and external-thread-answer-question enforces owner, readOnly, and stale guards', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ext-q-desktop-'))
  const ctx = fakeContext()
  let route
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    if (options.path === '/api/bot') route = options
    return origRegister(options)
  }
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const rt = makeBaseRuntime(home, ctx)
  await rt.load()
  assert.ok(route)

  const callOwnerFetch = async (endpoint, payload = {}) => {
    const res = await route.fetch(new Request('http://dsh.internal/api/bot', {
      method: 'POST',
      headers: { host: '127.0.0.1:7000', origin: 'http://127.0.0.1:7000', 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload }),
    }))
    return { status: res.status, body: await res.json() }
  }

  rt.state.externalSessions = {
    thr_q: {
      threadId: 'thr_q',
      botId: 'alpha',
      callerId: 'alice',
      callerName: 'Alice',
      threadKey: 'ios-123',
      role: 'root',
      rootWorkId: 'w_ext_q',
      sessionId: 'ses_ext_q',
      sessionEpoch: 1,
      segments: [],
      createdAt: 100,
      updatedAt: 200,
    },
  }
  const waits = new Map([
    ['wt_q_live', {
      waitId: 'wt_q_live',
      workId: 'w_ext_q',
      kind: 'user_question',
      status: 'open',
      createdAt: 300,
      meta: {
        questionId: 'q_live',
        version: 2,
        question: 'Archive this link?',
        detail: 'From X',
        options: [{ label: 'Save link' }, { label: 'Skip' }],
        multiSelect: false,
        sessionId: 'ses_ext_q',
        callId: 'call_q_live',
      },
    }],
  ])
  const work = {
    workId: 'w_ext_q',
    originKind: 'external',
    externalRunId: 'run_q_1',
    status: 'waiting',
    updatedAt: 300,
    meta: { callerName: 'Alice', external: { runId: 'run_q_1', callerId: 'alice' } },
  }
  const kicked = []
  const emitted = []
  rt.kickScheduler = async (arg) => { kicked.push(arg) }
  rt.onExternalRunChanged?.(snap => emitted.push(snap))
  let answerCalls = 0
  const db = {
    readonly: false,
    isClosed: () => false,
    getWork: id => (id === 'w_ext_q' ? work : undefined),
    getWait: id => waits.get(id),
    listWorks: () => [],
    listWaits: ({ workId, kind, status }) => [...waits.values()].filter(w =>
      (!workId || w.workId === workId)
      && (!kind || w.kind === kind)
      && (!status || w.status === status)),
    answerExternalQuestionWait: (args) => {
      answerCalls += 1
      const w = waits.get(args.waitId)
      if (!w || w.status !== 'open') {
        throw Object.assign(new Error('Question wait is already answered'), { code: 'coordination/conflict', status: 409 })
      }
      assert.equal(args.answeredBy, 'desktop')
      assert.equal(args.answer, 'Save link')
      w.status = 'resolved'
      work.status = 'queued'
      return {
        ok: true,
        replayed: false,
        workWoken: true,
        wait: w,
        work,
        snapshot: { runId: 'run_q_1', rootWorkId: 'w_ext_q', status: 'queued', stateVersion: 4 },
      }
    },
    evaluateExternalRootTransition: () => ({ changed: false }),
  }
  rt.existingCoordDb = () => db
  rt.coordDb = db

  // Live state exposes externalQuestions and includes the wait in inbox.items with externalContext
  const liveRes = await callOwnerFetch('state', {})
  assert.equal(liveRes.body.ok, true, JSON.stringify(liveRes.body.error))
  const card = liveRes.body.value.externalQuestions?.thr_q
  assert.equal(card?.waitId, 'wt_q_live')
  assert.equal(card?.question, 'Archive this link?')
  assert.equal(card?.callId, 'call_q_live')
  const inboxItem = liveRes.body.value.inbox?.items?.find(item => item.kind === 'question' && item.ref === 'wt_q_live')
  assert.ok(inboxItem, 'external user_question must appear in inbox.items')
  assert.equal(inboxItem.externalContext?.threadId, 'thr_q')
  assert.equal(inboxItem.externalContext?.callerName, 'Alice')

  // Non-owner channelCall refused even with forged localDesktop
  const refused = await rt.channelCall('external-thread-answer-question', { threadId: 'thr_q', waitId: 'wt_q_live', answer: { selected: ['Save link'] } }, undefined, { requestOrigin: 'http://dsh.internal', localDesktop: true })
  assert.equal(refused.ok, false)
  assert.equal(refused.error?.code, 'bot/refused')
  assert.equal(answerCalls, 0)

  // Read-only window refused (channel.js calls refreshCoordDb when readOnly toggles, so restore mock coordDb after)
  rt.readOnly = () => 'Secondary window'
  const roRes = await callOwnerFetch('external-thread-answer-question', { threadId: 'thr_q', waitId: 'wt_q_live', version: 2, answer: { selected: ['Save link'] } })
  assert.equal(roRes.body.ok, false)
  assert.equal(roRes.body.error?.code, 'bot/read-only')
  rt.readOnly = () => undefined
  rt.coordDb = db

  // Owner answer succeeds, kicks scheduler, emits fallback snapshot, clears wait
  const okRes = await callOwnerFetch('external-thread-answer-question', { threadId: 'thr_q', waitId: 'wt_q_live', version: 2, answer: { selected: ['Save link'] } })
  assert.equal(okRes.body.ok, true, JSON.stringify(okRes.body.error))
  assert.equal(okRes.body.value.status, 'queued')
  assert.deepEqual(kicked, [{ workId: 'w_ext_q' }])
  assert.equal(emitted.some(s => s.runId === 'run_q_1' && s.stateVersion === 4), true)

  // Second answer returns bot/stale
  const staleRes = await callOwnerFetch('external-thread-answer-question', { threadId: 'thr_q', waitId: 'wt_q_live', version: 2, answer: { selected: ['Skip'] } })
  assert.equal(staleRes.body.ok, false)
  assert.equal(staleRes.body.error?.code, 'bot/stale')

  // Live state no longer lists the answered question
  const afterRes = await callOwnerFetch('state', {})
  assert.equal(afterRes.body.value.externalQuestions?.thr_q, undefined)
  assert.equal(afterRes.body.value.inbox?.items?.some(item => item.ref === 'wt_q_live'), false)

  // paused and needs_verification root works do not expose open user_question waits in externalQuestions or inbox
  waits.set('wt_q_paused', {
    waitId: 'wt_q_paused',
    workId: 'w_ext_q',
    kind: 'user_question',
    status: 'open',
    createdAt: 400,
    meta: { questionId: 'q_paused', version: 3, question: 'Paused Q?', options: [{ label: 'Ok' }] },
  })
  for (const st of ['paused', 'needs_verification']) {
    work.status = st
    const pausedRes = await callOwnerFetch('state', {})
    assert.equal(pausedRes.body.value.externalQuestions?.thr_q, undefined, `${st} must hide external question card`)
    assert.equal(pausedRes.body.value.inbox?.items?.some(item => item.ref === 'wt_q_paused'), false, `${st} must hide question from inbox`)
  }
})

test('desktop main chat read_own_chat inspects own root external threads read-only while preserving isolation', async (t) => {
  const { install: installChatIndex } = await import('../src/host/chat-index.js')
  const { historyEntry } = await import('../src/host/parts.js')
  const home = mkdtempSync(join(tmpdir(), 'ext-roc-'))
  const ctx = fakeContext()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const now = Date.now()
  const sessions = new Map([
    ['alpha', [{ event: { seq: 0, time: now - 5000, type: 'user/message', data: { content: [{ type: 'text', text: 'check backlog' }], source: { kind: 'user' } } } }]],
    ['ses-ext-1', [
      { event: { seq: 0, time: now - 4000, type: 'user/message', data: { content: [{ type: 'text', text: 'import link alpha-item' }], source: { kind: 'bot', role: 'request', coordWorkId: 'w_ext_1' } } } },
      { event: { seq: 1, time: now - 3500, type: 'tool/call', data: { callId: 'call_ext_1', name: 'asset_check', arguments: JSON.stringify({ url: 'https://example.com/a' }) } } },
      { event: { seq: 2, time: now - 3400, type: 'tool/result', data: { message: { toolCallId: 'call_ext_1', toolName: 'asset_check', content: [{ type: 'text', text: 'unique-asset-output' }] } } } },
      { event: { seq: 3, time: now - 3000, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'need full post text' }] } } } },
    ]],
    ['ses-ext-2', [
      { event: { seq: 0, time: now - 2000, type: 'user/message', data: { content: [{ type: 'image', attachment: { attachmentId: 'att_1', name: 'shot.png', mediaType: 'image/png' } }], source: { kind: 'bot', role: 'request', coordWorkId: 'w_ext_2' } } } },
    ]],
    ['ses-ext-3', [
      { event: { seq: 0, time: now - 1000, type: 'user/message', data: { content: [{ type: 'text', text: 'bob default msg' }], source: { kind: 'bot', role: 'request', coordWorkId: 'w_ext_3' } } } },
    ]],
  ])
  ctx.sessionController = {
    ...(ctx.sessionController ?? {}),
    events: async ({ address, beforeSeq, throughSeq, maxMessages = 100 }) => {
      const all = sessions.get(address.sessionId) ?? []
      const upper = throughSeq === undefined ? all : all.filter(r => r.event.seq <= throughSeq)
      const filtered = beforeSeq === undefined ? upper : upper.filter(r => r.event.seq < beforeSeq)
      const start = Math.max(0, filtered.length - maxMessages)
      return { records: filtered.slice(start), hasMore: start > 0 }
    },
  }
  const rt = makeBaseRuntime(home, ctx)
  await rt.load()
  rt.ctx.sessionController = ctx.sessionController
  rt.historyEntry = historyEntry
  rt.partsOfThread = (botId, sid) => [{ sessionId: sid ?? botId, number: 1, startedAt: now - 10000 }]
  rt.partsOf = () => []
  rt.clock = ms => new Date(ms).toISOString().slice(11, 16)
  rt.state.externalSessions = {
    thr_1: { threadId: 'thr_1', botId: 'alpha', callerId: 'alice', callerName: 'Alice', threadKey: 'ios-20261225', role: 'root', rootWorkId: 'w_ext_1', sessionId: 'ses-ext-1', sessionEpoch: 1, segments: [], createdAt: now - 4000, updatedAt: now - 3000, preview: 'import link alpha-item' },
    thr_2: { threadId: 'thr_2', botId: 'alpha', callerId: 'alice', callerName: 'Alice', threadKey: 'default', role: 'root', rootWorkId: 'w_ext_2', sessionId: 'ses-ext-2', sessionEpoch: 1, segments: [], createdAt: now - 2000, updatedAt: now - 2000 },
    thr_3: { threadId: 'thr_3', botId: 'alpha', callerId: 'bob', callerName: '', threadKey: 'default', role: 'root', rootWorkId: 'w_ext_3', sessionId: 'ses-ext-3', sessionEpoch: 1, segments: [], createdAt: now - 1000, updatedAt: now - 1000 },
    'sub:w_sub': { threadId: 'sub:w_sub', botId: 'alpha', callerId: 'alice', threadKey: 'sub:w_sub', role: 'sub', rootWorkId: 'w_ext_1', sessionId: 'ses-sub', sessionEpoch: 1, segments: [], createdAt: now - 900, updatedAt: now - 900 },
    thr_other: { threadId: 'thr_other', botId: 'beta', callerId: 'carol', threadKey: 'other', role: 'root', rootWorkId: 'w_ext_other', sessionId: 'ses-other', sessionEpoch: 1, segments: [], createdAt: now - 800, updatedAt: now - 800 },
  }
  rt.state.bots.alpha.tasks = [{ id: 'task_alpha_1', title: 'Alpha task', status: 'running', sessionId: 'task-alpha', startedAt: now - 5000 }]
  rt.state.rooms.room1 = { id: 'room1', name: 'Ops Room', members: ['alpha'], sessions: { alpha: 'grp-alpha' } }
  rt.externalOwners ??= new Map()
  rt.externalOwners.set('ses-ext-1', { threadId: 'thr_1', botId: 'alpha', callerId: 'alice', threadKey: 'ios-20261225', role: 'root', rootWorkId: 'w_ext_1', sessionEpoch: 1 })
  rt.groupOwners.set('grp-alpha', { botId: 'alpha', roomId: 'room1' })
  rt.taskOwners ??= new Map()
  rt.taskOwners.set('task-alpha', { botId: 'alpha', taskId: 't1' })
  rt.existingCoordDb = () => ({
    isClosed: () => false,
    getWork: id => (id === 'w_ext_1'
      ? { workId: id, status: 'done', resultSummary: 'need full post text', updatedAt: now - 2900 }
      : id === 'w_ext_3'
        ? { workId: id, status: 'done', meta: { callerName: 'Robert' }, updatedAt: now - 900 }
        : null),
    listWaits: () => [],
    latestInboxPreview: () => '',
  })
  installChatIndex(rt)

  // Attachment-only external user/message synthesizes a compact preview for indexing.
  const attEntry = historyEntry(sessions.get('ses-ext-2')[0].event, false)
  assert.equal(attEntry.text, '[attachment: shot.png]')

  const readOwnChat = rt.teamTools.find(t => t.name === 'read_own_chat')
  const mainExec = { agent: { id: 'alpha', session: { id: 'alpha' } } }

  // Overview lists own root external threads only (excludes sub and other Bot).
  const ov = await readOwnChat.execute({ view: 'overview' }, mainExec)
  assert.match(ov, /External threads \(3 active/)
  assert.match(ov, /thr_1/)
  assert.match(ov, /Alice · ios-20261225/)
  assert.match(ov, /completed/)
  assert.match(ov, /need full post text/)
  assert.doesNotMatch(ov, /sub:w_sub/)
  assert.doesNotMatch(ov, /thr_other/)

  // Inspect by threadId, unique threadKey, and caller · threadKey label.
  const byId = await readOwnChat.execute({ external_thread: 'thr_1', view: 'browse', include_tools: true }, mainExec)
  assert.match(byId, /import link alpha-item/)
  assert.match(byId, /need full post text/)
  assert.match(byId, /asset_check/)

  const byKey = await readOwnChat.execute({ external_thread: 'ios-20261225', query: 'alpha-item' }, mainExec)
  assert.match(byKey, /import link alpha-item/)

  const byLabel = await readOwnChat.execute({ external_thread: 'Alice · ios-20261225', view: 'tools', tool: 'asset_check' }, mainExec)
  assert.match(byLabel, /call_ext_1/)
  assert.match(byLabel, /unique-asset-output/)

  const recalled = await readOwnChat.execute({ external_thread: 'thr_1', call_id: 'call_ext_1' }, mainExec)
  assert.match(recalled, /unique-asset-output/)

  const byAround = await readOwnChat.execute({ external_thread: 'thr_1', around: '#0' }, mainExec)
  assert.match(byAround, /import link alpha-item/)

  const attBrowse = await readOwnChat.execute({ external_thread: 'thr_2', view: 'browse' }, mainExec)
  assert.match(attBrowse, /\[attachment: shot\.png\]/)

  const byWorkCallerLabel = await readOwnChat.execute({ external_thread: 'Robert · default', view: 'browse' }, mainExec)
  assert.match(byWorkCallerLabel, /bob default msg/)
  assert.match(byWorkCallerLabel, /Robert · default/)

  // Duplicate threadKey across callers asks for disambiguation.
  const dup = await readOwnChat.execute({ external_thread: 'default' }, mainExec)
  assert.match(dup, /Several external threads share threadKey "default"/)
  assert.match(dup, /thr_2/)
  assert.match(dup, /thr_3/)
  assert.match(dup, /Robert · default/)

  // Isolation preserved: external, group, and task sessions cannot list or inspect external threads,
  // while group and task sessions keep their own tasks and groups in overview.
  const extOv = await readOwnChat.execute({ view: 'overview' }, { agent: { id: 'ses-ext-1' } })
  assert.doesNotMatch(extOv, /External threads/)
  assert.match(await readOwnChat.execute({ external_thread: 'thr_2' }, { agent: { id: 'ses-ext-1' } }), /External sessions cannot query other external threads/)
  const grpOv = await readOwnChat.execute({ view: 'overview' }, { agent: { id: 'grp-alpha' } })
  assert.doesNotMatch(grpOv, /External threads/)
  assert.match(grpOv, /Background tasks/)
  assert.match(grpOv, /Alpha task/)
  assert.match(grpOv, /Ops Room/)
  assert.match(await readOwnChat.execute({ external_thread: 'thr_1' }, { agent: { id: 'grp-alpha' } }), /desktop main chat/)
  const taskOv = await readOwnChat.execute({ view: 'overview' }, { agent: { id: 'task-alpha' } })
  assert.doesNotMatch(taskOv, /External threads/)
  assert.match(taskOv, /Background tasks/)
  assert.match(taskOv, /Alpha task/)
  assert.match(taskOv, /Ops Room/)
  assert.match(await readOwnChat.execute({ external_thread: 'thr_1' }, { agent: { id: 'task-alpha' } }), /desktop main chat/)
})

test('Chief external run tools: list_external_runs, resolve_external_input (no rerun), cancel_external_run, list_bots hint, and stop_bot real cancel', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ext-chief-tools-'))
  const ctx = fakeContext()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const rt = makeBaseRuntime(home, ctx, {
    bots: {
      main: { id: 'main', name: 'Chief', role: 'Lead', instructions: '', sessionId: 'main', createdAt: 1 },
      entry: { id: 'entry', name: '项目入口', role: 'Entry', instructions: 'entry', sessionId: 'entry', externalAccess: true, createdAt: 2 },
      worker: { id: 'worker', name: 'Worker', role: 'Exec', instructions: 'work', sessionId: 'worker', externalAccess: false, createdAt: 3 },
    },
    rooms: {},
  })
  await rt.load()
  await new Promise(resolve => setImmediate(resolve))
  let kicks = 0
  rt.kickScheduler = async () => { kicks += 1 }
  rt.stopSession = async (sid) => { rt.live.delete(sid) }
  const db = openCoordinationDb({ path: join(home, 'coord.sqlite') })
  t.after(() => db.close())
  rt.coordDb = db
  rt.existingCoordDb = () => db

  // Seed 3 external root threads on 项目入口:
  // - thr_wait: needs_input with open user_question wait
  // - thr_run: running
  // - thr_idle: completed
  rt.state.externalSessions = {
    thr_wait: {
      threadId: 'thr_wait', botId: 'entry', callerId: 'alice', callerName: 'Alice', threadKey: 'k-wait',
      role: 'root', rootWorkId: 'w_ext_wait', sessionId: 'ses_ext_wait', sessionEpoch: 1, segments: [], createdAt: 100, updatedAt: 300,
    },
    thr_run: {
      threadId: 'thr_run', botId: 'entry', callerId: 'bob', callerName: 'Bob', threadKey: 'k-run',
      role: 'root', rootWorkId: 'w_ext_run', sessionId: 'ses_ext_run', sessionEpoch: 1, segments: [], createdAt: 100, updatedAt: 250,
    },
    thr_idle: {
      threadId: 'thr_idle', botId: 'entry', callerId: 'carol', callerName: 'Carol', threadKey: 'k-idle',
      role: 'root', rootWorkId: 'w_ext_idle', sessionId: 'ses_ext_idle', sessionEpoch: 1, segments: [], createdAt: 100, updatedAt: 150,
    },
  }
  rt.externalOwners ??= new Map()
  for (const e of Object.values(rt.state.externalSessions)) {
    rt.externalOwners.set(e.sessionId, { threadId: e.threadId, botId: e.botId, callerId: e.callerId, threadKey: e.threadKey, role: 'root', rootWorkId: e.rootWorkId, sessionEpoch: 1, createdAt: e.createdAt })
  }

  db.openExternalRootWork({ runId: 'run_wait', rootWorkId: 'w_ext_wait', botId: 'entry', threadId: 'thr_wait', logicalAddress: 'ext:thr_wait', sessionId: 'ses_ext_wait', callerId: 'alice', requestId: 'req_wait', text: 'Need help?' })
  const { claimToken: c0 } = db.claimReady({ botId: 'entry', claimOwner: 'test', workId: 'w_ext_wait' })
  db.addWait({
    waitId: 'wt_q_1',
    workId: 'w_ext_wait',
    kind: 'user_question',
    targetId: 'question:q1',
    required: true,
    meta: { questionId: 'q1', version: 2, question: 'Should we archive it?', options: [{ label: 'Archive' }, { label: 'Skip' }], sessionId: 'ses_ext_wait' },
  })
  db.yieldWork({ workId: 'w_ext_wait', claimToken: c0, nextStatus: 'waiting' })

  db.openExternalRootWork({ runId: 'run_run', rootWorkId: 'w_ext_run', botId: 'entry', threadId: 'thr_run', logicalAddress: 'ext:thr_run', sessionId: 'ses_ext_run', callerId: 'bob', requestId: 'req_run', text: 'Running task' })
  db.claimReady({ botId: 'entry', claimOwner: 'test', workId: 'w_ext_run' })
  rt.live.set('ses_ext_run', { turn: 1, since: Date.now() })

  db.openExternalRootWork({ runId: 'run_idle', rootWorkId: 'w_ext_idle', botId: 'entry', threadId: 'thr_idle', logicalAddress: 'ext:thr_idle', sessionId: 'ses_ext_idle', callerId: 'carol', requestId: 'req_idle', text: 'Old task' })
  db.settleWork({ workId: 'w_ext_idle', outcome: 'done', force: true, summary: 'Done earlier', notifyParents: false, evaluatedByExternalArbiter: true })

  // Capture scheduler wakes, emitted snapshots, silent notes, and cancelExternalRun calls.
  const emitted = []
  const notes = []
  const cancels = []
  rt.onExternalRunChanged?.(snap => emitted.push(snap))
  rt.dispatchNote = async (targetAddr, msgSpec, opts) => {
    notes.push({ targetAddr, opts, text: msgSpec?.content?.[0]?.text ?? '' })
    if (opts?.workId) {
      db.receiveMessage({
        workId: opts.workId,
        kind: 'note',
        dedupKey: opts.dedupKey ?? opts.idempotencyKey,
        senderAddress: opts.senderAddress ?? 'fg:main',
        senderBotId: opts.senderBotId,
        bodyPreview: opts.bodyPreview ?? '',
        payload: opts.payload ?? {},
        wake: false,
      })
    }
    return { delivered: true, queuedInDb: true }
  }
  const origCancelExternalRun = rt.cancelExternalRun.bind(rt)
  rt.cancelExternalRun = async (args) => {
    cancels.push(args)
    return origCancelExternalRun(args)
  }

  // One-way visibility matrix:
  // - external session (root/sub): hidden & refused
  // - unrelated non-external Bot (worker): hidden & cross-Bot refused
  // - owning entry Bot (entry in desktop session): visible & self-scoped
  // - Chief (main): visible & team-wide
  for (const name of ['list_external_runs', 'cancel_external_run', 'resolve_external_input']) {
    assert.equal(BUILTIN_PACKS['team-admin'].tools.includes(name), false, `${name} must not stay Chief-only in team-admin`)
    assert.equal(rt.hiddenSessionTools('ses_ext_wait').has(name), true, `${name} must be hidden inside external sessions`)
    assert.equal(rt.hiddenSessionTools('worker').has(name), true, `${name} must be hidden from unrelated non-external Bots`)
    assert.equal(rt.hiddenSessionTools('entry').has(name), false, `${name} must be visible to owning entry Bot in its desktop chat`)
    assert.equal(rt.hiddenSessionTools('main').has(name), false, `${name} must be visible to Chief`)
  }

  const toolOf = name => rt.teamTools.find(t => t.name === name)
  const listExternal = toolOf('list_external_runs')
  const cancelExternal = toolOf('cancel_external_run')
  const resolveExternal = toolOf('resolve_external_input')
  const cancelWorkTool = toolOf('cancel_work')
  const listBots = toolOf('list_bots')
  const stopBot = toolOf('stop_bot')

  // External sessions cannot inspect, cancel, or resolve external runs.
  await assert.rejects(() => listExternal.execute({}, { agent: { id: 'ses_ext_wait' } }), /External sessions cannot inspect external runs/)
  await assert.rejects(() => cancelExternal.execute({ target: 'run_run' }, { agent: { id: 'ses_ext_wait' } }), /External sessions cannot cancel external runs/)
  await assert.rejects(() => resolveExternal.execute({ target: 'wt_q_1' }, { agent: { id: 'ses_ext_wait' } }), /External sessions cannot resolve external input waits/)

  // Unrelated ordinary Bot (worker) cannot access 项目入口's external runs.
  await assert.rejects(() => listExternal.execute({ bot: '项目入口' }, { agent: { id: 'worker' } }), /Only the Main Bot \(Chief\)/)
  await assert.rejects(() => cancelExternal.execute({ target: 'run_run' }, { agent: { id: 'worker' } }), /Only the Main Bot \(Chief\)/)
  await assert.rejects(() => resolveExternal.execute({ target: 'wt_q_1' }, { agent: { id: 'worker' } }), /Only the Main Bot \(Chief\)/)
  await assert.rejects(() => cancelWorkTool.execute({ target: 'w_ext_run' }, { agent: { id: 'worker' } }), /Only 项目入口 or the Main Bot/)

  // Entry Bot itself cannot inspect another Bot's external runs either, and gets empty list for itself when passing nothing else? Wait: it sees its own runs.
  await assert.rejects(() => listExternal.execute({ bot: 'Worker' }, { agent: { id: 'entry' } }), /Only the Main Bot \(Chief\)/)
  const entryOwnList = await listExternal.execute({}, { agent: { id: 'entry' } })
  assert.match(entryOwnList, /External runs \(2, filter: active\)/)
  assert.match(entryOwnList, /thread=thr_wait/)
  assert.match(entryOwnList, /thread=thr_run/)

  // list_bots surfaces external waiting/active counts to Chief on 项目入口's now: line,
  // to 项目入口 itself on its own `external:` line, and hides them from unrelated Bots.
  const chiefBots = await listBots.execute({}, { agent: { id: 'main' } })
  assert.match(chiefBots, /项目入口[\s\S]*now: idle; 1 external run waiting, 1 external run active — call list_external_runs/)
  const entryBots = await listBots.execute({}, { agent: { id: 'entry' } })
  assert.match(entryBots, /项目入口[\s\S]*external: 1 external run waiting, 1 external run active — call list_external_runs/)
  const workerBots = await listBots.execute({}, { agent: { id: 'worker' } })
  assert.doesNotMatch(workerBots, /external run/)

  // list_external_runs returns needs_input (with waitId, question, options) and running by default, omits completed unless status='all'.
  const activeList = await listExternal.execute({}, { agent: { id: 'main' } })
  assert.match(activeList, /External runs \(2, filter: active\)/)
  assert.match(activeList, /needs_input[\s\S]*thread=thr_wait[\s\S]*wt_q_1[\s\S]*Should we archive it\?[\s\S]*Archive \/ Skip/)
  assert.match(activeList, /running[\s\S]*thread=thr_run/)
  assert.doesNotMatch(activeList, /thr_idle/)
  const allList = await listExternal.execute({ status: 'all' }, { agent: { id: 'main' } })
  assert.match(allList, /External runs \(3, filter: all\)/)
  assert.match(allList, /completed[\s\S]*thread=thr_idle/)

  // Guard checks on resolveExternalQuestionWait: version mismatch, active child work, non-question required wait.
  assert.throws(
    () => db.resolveExternalQuestionWait({ rootWorkId: 'w_ext_wait', waitId: 'wt_q_1', version: 99, summary: 'bad version' }),
    err => err.code === 'coordination/conflict',
  )
  db.addWait({ waitId: 'wt_apv_block', workId: 'w_ext_wait', kind: 'approval', targetId: 'apv:1', required: true, meta: { tool: 'bash' } })
  assert.throws(
    () => db.resolveExternalQuestionWait({ rootWorkId: 'w_ext_wait', waitId: 'wt_q_1', summary: 'blocked by approval' }),
    err => err.code === 'coordination/conflict' && /non-question required waits/i.test(err.message),
  )
  db.resolveWait({ waitId: 'wt_apv_block', status: 'cancelled', resolution: { reason: 'cleanup' } })

  db.createWork({
    workId: 'w_ext_wait_child', botId: 'worker', kind: 'task', logicalAddress: 'ext:sub:w_ext_wait_child',
    originKind: 'external', rootWorkId: 'w_ext_wait', parentWorkId: 'w_ext_wait', status: 'running',
  })
  assert.throws(
    () => db.resolveExternalQuestionWait({ rootWorkId: 'w_ext_wait', waitId: 'wt_q_1', summary: 'has child' }),
    err => err.code === 'coordination/conflict' && /delegated child/i.test(err.message),
  )
  db.settleWork({ workId: 'w_ext_wait_child', outcome: 'done', force: true, summary: 'child done', notifyParents: false, evaluatedByExternalArbiter: true })

  // Add second open question on thr_run briefly to test multi-thread disambiguation by Bot name.
  db.addWait({ waitId: 'wt_q_2', workId: 'w_ext_run', kind: 'user_question', targetId: 'question:q2', required: true, meta: { question: 'Second question?' } })
  const disambig = await resolveExternal.execute({ target: '项目入口' }, { agent: { id: 'main' } })
  assert.match(disambig, /Multiple external runs matched/)
  assert.match(disambig, /wt_q_1/)
  assert.match(disambig, /wt_q_2/)
  db.resolveWait({ waitId: 'wt_q_2', status: 'cancelled', resolution: { reason: 'cleanup' } })

  // Confirm externalQuestionsView and inboxView show wt_q_1 before resolve.
  assert.ok(rt.externalQuestionsView().thr_wait)
  assert.ok(rt.inboxView().items.some(i => i.kind === 'question' && i.ref === 'wt_q_1'))

  // Entry Bot itself resolves its own sole open question (omitting target!) without waking to re-run.
  const versionBefore = db.getWork('w_ext_wait').externalStateVersion
  const resolveMsg = await resolveExternal.execute(
    { resolution: 'Already handled manually in backlog.' },
    { agent: { id: 'entry' } },
  )
  assert.match(resolveMsg, /Closed external question wt_q_1/)
  assert.match(resolveMsg, /without waking 项目入口 to re-run/)

  const doneWaitRoot = db.getWork('w_ext_wait')
  assert.equal(doneWaitRoot.status, 'done')
  assert.ok(doneWaitRoot.externalStateVersion > versionBefore)
  assert.equal(db.listWaits({ workId: 'w_ext_wait', status: 'open' }).length, 0)
  const rawDb = new DatabaseSync(join(home, 'coord.sqlite'), { readOnly: true })
  t.after(() => rawDb.close())
  assert.equal(rawDb.prepare('SELECT COUNT(*) AS n FROM ready WHERE work_id = ?').get('w_ext_wait').n, 0)
  assert.equal(kicks, 0, 'resolve_external_input must not wake scheduler')
  assert.equal(db.listInbox('w_ext_wait', { unreadOnly: true, includeNotes: false }).length, 0)
  assert.equal(notes.some(n => n.targetAddr === 'ext:thr_wait' && /Already handled manually/.test(n.text)), true)
  const snap = emitted.find(s => s.rootWorkId === 'w_ext_wait' && s.status === 'completed')
  assert.ok(snap, 'must emit completed external run snapshot')
  assert.equal(snap.needsInput, null)
  assert.equal(snap.replyText, 'Closed without re-running.')
  assert.doesNotMatch(snap.replyText, /Already handled manually/)
  assert.match(rt.state.externalSessions.thr_wait.preview ?? '', /Already handled manually/)
  assert.equal(rt.externalQuestionsView().thr_wait, undefined)
  assert.equal(rt.inboxView().items.some(i => i.kind === 'question' && i.ref === 'wt_q_1'), false)

  // Replay is idempotent.
  const replayed = db.resolveExternalQuestionWait({ rootWorkId: 'w_ext_wait', waitId: 'wt_q_1', summary: 'retry' })
  assert.equal(replayed.ok, true)
  assert.equal(replayed.replayed, true)

  // Seed another active run so we can verify cancel_external_run isolation + disambiguation + cancel_work + stop_bot real cancel.
  rt.state.externalSessions.thr_run_2 = {
    threadId: 'thr_run_2', botId: 'entry', callerId: 'dave', callerName: 'Dave', threadKey: 'k-run-2',
    role: 'root', rootWorkId: 'w_ext_run_2', sessionId: 'ses_ext_run_2', sessionEpoch: 1, segments: [], createdAt: 100, updatedAt: 260,
  }
  rt.externalOwners.set('ses_ext_run_2', { threadId: 'thr_run_2', botId: 'entry', callerId: 'dave', threadKey: 'k-run-2', role: 'root', rootWorkId: 'w_ext_run_2', sessionEpoch: 1, createdAt: 100 })
  db.openExternalRootWork({ runId: 'run_run_2', rootWorkId: 'w_ext_run_2', botId: 'entry', threadId: 'thr_run_2', logicalAddress: 'ext:thr_run_2', sessionId: 'ses_ext_run_2', callerId: 'dave', requestId: 'req_run_2', text: 'Second run' })
  db.claimReady({ botId: 'entry', claimOwner: 'test', workId: 'w_ext_run_2' })
  rt.live.set('ses_ext_run_2', { turn: 1, since: Date.now() })

  const cancelAmbig = await cancelExternal.execute({ target: '项目入口' }, { agent: { id: 'main' } })
  assert.match(cancelAmbig, /Multiple external runs matched/)
  assert.match(cancelAmbig, /run_run/)
  assert.match(cancelAmbig, /run_run_2/)

  // Entry Bot cancels only its own run_run via cancel_external_run; run_run_2 stays active.
  const cancelRes = await cancelExternal.execute({ target: 'run_run', reason: 'Superseded' }, { agent: { id: 'entry' } })
  assert.match(cancelRes, /Cancelled external run run_run/)
  assert.equal(db.getWork('w_ext_run').status, 'stopped')
  assert.equal(db.getWork('w_ext_run_2').status, 'running')
  assert.equal(cancels.some(c => c.rootWorkId === 'w_ext_run'), true)

  // cancel_work hint when querying by Bot name with active external run.
  const cancelHint = await cancelWorkTool.execute({ target: '项目入口' }, { agent: { id: 'main' } })
  assert.match(cancelHint, /1 active external run/)

  // Entry Bot can cancel its own external work via cancel_work by workId; stop_bot also works for Chief.
  rt.state.externalSessions.thr_run_3 = {
    threadId: 'thr_run_3', botId: 'entry', callerId: 'eve', callerName: 'Eve', threadKey: 'k-run-3',
    role: 'root', rootWorkId: 'w_ext_run_3', sessionId: 'ses_ext_run_3', sessionEpoch: 1, segments: [], createdAt: 100, updatedAt: 270,
  }
  rt.externalOwners.set('ses_ext_run_3', { threadId: 'thr_run_3', botId: 'entry', callerId: 'eve', threadKey: 'k-run-3', role: 'root', rootWorkId: 'w_ext_run_3', sessionEpoch: 1, createdAt: 100 })
  db.openExternalRootWork({ runId: 'run_run_3', rootWorkId: 'w_ext_run_3', botId: 'entry', threadId: 'thr_run_3', logicalAddress: 'ext:thr_run_3', sessionId: 'ses_ext_run_3', callerId: 'eve', requestId: 'req_run_3', text: 'Third run' })
  db.claimReady({ botId: 'entry', claimOwner: 'test', workId: 'w_ext_run_3' })
  rt.live.set('ses_ext_run_3', { turn: 1, since: Date.now() })

  const cwRes = await cancelWorkTool.execute({ target: 'w_ext_run_3', reason: 'Entry self-cancel' }, { agent: { id: 'entry' } })
  assert.match(cwRes, /Cancelled external run run_run_3/)
  assert.equal(db.getWork('w_ext_run_3').status, 'stopped')
  assert.equal(db.getWork('w_ext_run_2').status, 'running')

  // stop_bot on 项目入口 with only open external run_run_2 must genuinely call cancelExternalRun.
  const stopMsg = await stopBot.execute({ bot: '项目入口', reason: 'Reset stuck entry' }, { agent: { id: 'main' } })
  assert.match(stopMsg, /1 external run/)
  assert.doesNotMatch(stopMsg, /1 open work/)
  assert.equal(db.getWork('w_ext_run_2').status, 'stopped')
  assert.equal(cancels.some(c => c.rootWorkId === 'w_ext_run_2'), true)
})

test('External governance review fixes: H1-H3, M4-M8, and L9', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ext-review-fixes-'))
  const ctx = fakeContext()
  let route
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    if (options.path === '/api/bot') route = options
    return origRegister(options)
  }
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const rt = makeBaseRuntime(home, ctx, {
    bots: {
      main: { id: 'main', name: 'Chief', role: 'Lead', instructions: '', sessionId: 'main', createdAt: 1 },
      entry: { id: 'entry', name: '项目入口', role: 'Entry', instructions: 'entry', sessionId: 'entry', externalAccess: true, createdAt: 2 },
      worker: { id: 'worker', name: 'Worker', role: 'Exec', instructions: 'work', sessionId: 'worker', externalAccess: false, createdAt: 3 },
    },
    rooms: {},
  })
  await rt.load()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(route)
  const callOwnerFetch = async (endpoint, payload = {}) => {
    const res = await route.fetch(new Request('http://dsh.internal/api/bot', {
      method: 'POST',
      headers: { host: '127.0.0.1:7000', origin: 'http://127.0.0.1:7000', 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload }),
    }))
    return res.json()
  }
  rt.kickScheduler = async () => {}
  rt.stopSession = async (sid) => { rt.live.delete(sid) }
  const db = openCoordinationDb({ path: join(home, 'coord.sqlite') })
  t.after(() => db.close())
  rt.coordDb = db
  rt.existingCoordDb = () => db

  const emitted = []
  const notes = []
  const pairLogs = []
  const pairDelivered = []
  const cancels = []
  let dispatchMode = 'delivered'
  rt.onExternalRunChanged?.(snap => emitted.push(snap))
  rt.recordPairExchange = async (entry) => { pairLogs.push(entry); return entry.id }
  rt.markPairExchangeDelivered = async (entry) => { pairDelivered.push(entry) }
  rt.dispatchNote = async (targetAddr, msgSpec, opts) => {
    notes.push({ targetAddr, opts, text: msgSpec?.content?.[0]?.text ?? '' })
    if (dispatchMode === 'fallback') return { delivered: false, queuedInDb: false }
    return { delivered: true, queuedInDb: true }
  }
  const origCancelExternalRun = rt.cancelExternalRun.bind(rt)
  let failCancelWith = null
  rt.cancelExternalRun = async (args) => {
    cancels.push(args)
    if (failCancelWith) return failCancelWith
    return origCancelExternalRun(args)
  }

  const toolOf = name => rt.teamTools.find(tool => tool.name === name)
  const resolveExternal = toolOf('resolve_external_input')
  const cancelExternal = toolOf('cancel_external_run')
  const stopBot = toolOf('stop_bot')

  // Seed two active threads on entry; one has threadKey === entry.name ('项目入口') to verify H3.
  rt.state.externalSessions = {
    thr_alias: {
      threadId: 'thr_alias', botId: 'entry', callerId: 'alice', callerName: 'Alice', threadKey: '项目入口',
      role: 'root', rootWorkId: 'w_alias', sessionId: 'ses_alias', sessionEpoch: 1, segments: [], createdAt: 100, updatedAt: 200,
    },
    thr_sibling: {
      threadId: 'thr_sibling', botId: 'entry', callerId: 'bob', callerName: 'Bob', threadKey: 'other',
      role: 'root', rootWorkId: 'w_sibling', sessionId: 'ses_sibling', sessionEpoch: 1, segments: [], createdAt: 100, updatedAt: 210,
    },
  }
  rt.externalOwners ??= new Map()
  for (const e of Object.values(rt.state.externalSessions)) {
    rt.externalOwners.set(e.sessionId, { threadId: e.threadId, botId: e.botId, callerId: e.callerId, threadKey: e.threadKey, role: 'root', rootWorkId: e.rootWorkId, sessionEpoch: 1, createdAt: e.createdAt })
  }
  db.openExternalRootWork({ runId: 'run_alias', rootWorkId: 'w_alias', botId: 'entry', threadId: 'thr_alias', logicalAddress: 'ext:thr_alias', sessionId: 'ses_alias', callerId: 'alice', requestId: 'req_alias', text: 'Alias run' })
  const { claimToken: c1 } = db.claimReady({ botId: 'entry', claimOwner: 'test', workId: 'w_alias' })
  db.addWait({ waitId: 'wt_alias', workId: 'w_alias', kind: 'user_question', targetId: 'question:qa', required: true, meta: { version: 3, question: 'Alias Q?' } })
  db.yieldWork({ workId: 'w_alias', claimToken: c1, nextStatus: 'waiting' })

  db.openExternalRootWork({ runId: 'run_sibling', rootWorkId: 'w_sibling', botId: 'entry', threadId: 'thr_sibling', logicalAddress: 'ext:thr_sibling', sessionId: 'ses_sibling', callerId: 'bob', requestId: 'req_sibling', text: 'Sibling run' })
  const { claimToken: c2 } = db.claimReady({ botId: 'entry', claimOwner: 'test', workId: 'w_sibling' })
  db.addWait({ waitId: 'wt_sibling', workId: 'w_sibling', kind: 'user_question', targetId: 'question:qs', required: true, meta: { version: 1, question: 'Sibling Q?' } })
  db.yieldWork({ workId: 'w_sibling', claimToken: c2, nextStatus: 'waiting' })

  // H3: omitted target AND explicit target colliding with bot name both report ambiguity.
  const implicitResolve = await resolveExternal.execute({}, { agent: { id: 'entry' } })
  assert.match(implicitResolve, /Multiple external runs matched/)
  assert.match(implicitResolve, /wt_alias/)
  assert.match(implicitResolve, /wt_sibling/)
  const explicitAliasResolve = await resolveExternal.execute({ target: '项目入口' }, { agent: { id: 'entry' } })
  assert.match(explicitAliasResolve, /Multiple external runs matched/)
  assert.match(explicitAliasResolve, /wt_alias/)
  assert.match(explicitAliasResolve, /wt_sibling/)
  const implicitCancel = await cancelExternal.execute({}, { agent: { id: 'entry' } })
  assert.match(implicitCancel, /Multiple external runs matched/)
  assert.match(implicitCancel, /run_alias/)
  assert.match(implicitCancel, /run_sibling/)

  // H2: claimed running root, paused root, and needs_verification root cannot be force-completed.
  rt.state.externalSessions.thr_live_q = {
    threadId: 'thr_live_q', botId: 'entry', callerId: 'cara', callerName: 'Cara', threadKey: 'live-q',
    role: 'root', rootWorkId: 'w_live_q', sessionId: 'ses_live_q', sessionEpoch: 1, segments: [], createdAt: 100, updatedAt: 220,
  }
  rt.externalOwners.set('ses_live_q', { threadId: 'thr_live_q', botId: 'entry', callerId: 'cara', threadKey: 'live-q', role: 'root', rootWorkId: 'w_live_q', sessionEpoch: 1, createdAt: 100 })
  db.openExternalRootWork({ runId: 'run_live_q', rootWorkId: 'w_live_q', botId: 'entry', threadId: 'thr_live_q', logicalAddress: 'ext:thr_live_q', sessionId: 'ses_live_q', callerId: 'cara', requestId: 'req_live_q', text: 'Live Q' })
  const { claimToken: c3 } = db.claimReady({ botId: 'entry', claimOwner: 'test', workId: 'w_live_q' })
  db.addWait({ waitId: 'wt_live_q', workId: 'w_live_q', kind: 'user_question', targetId: 'question:ql', required: true, meta: { version: 1, question: 'Running Q?' } })
  assert.throws(
    () => db.resolveExternalQuestionWait({ rootWorkId: 'w_live_q', waitId: 'wt_live_q', version: 1, internalSummary: 'nope' }),
    err => err.code === 'coordination/conflict' && err.details?.status === 409,
  )
  db.yieldWork({ workId: 'w_live_q', claimToken: c3, nextStatus: 'paused' })
  assert.throws(
    () => db.resolveExternalQuestionWait({ rootWorkId: 'w_live_q', waitId: 'wt_live_q', version: 1, internalSummary: 'nope' }),
    err => err.code === 'coordination/conflict' && err.details?.status === 409 && /paused/.test(err.message),
  )

  // M4: conflict during resolveExternalQuestionWait writes NO silent note and leaves preview intact.
  db.createWork({
    workId: 'w_alias_child', botId: 'worker', kind: 'task', logicalAddress: 'ext:sub:w_alias_child',
    originKind: 'external', rootWorkId: 'w_alias', parentWorkId: 'w_alias', status: 'running',
  })
  const notesBeforeConflict = notes.length
  rt.state.externalSessions.thr_alias.preview = 'orig preview'
  await assert.rejects(
    () => resolveExternal.execute({ target: 'wt_alias', resolution: 'Should not write note' }, { agent: { id: 'entry' } }),
    /delegated child/i,
  )
  assert.equal(notes.length, notesBeforeConflict)
  assert.equal(rt.state.externalSessions.thr_alias.preview, 'orig preview')
  db.settleWork({ workId: 'w_alias_child', outcome: 'done', force: true, summary: 'done', notifyParents: false, evaluatedByExternalArbiter: true })

  // H1 + M5: separate external_reply from internal resolution note, and retain pendingNotes when zeroWakeNote is false.
  dispatchMode = 'fallback'
  await resolveExternal.execute(
    { target: 'wt_alias', resolution: 'Internal backlog #42 secret note', external_reply: 'Handled in ticket.' },
    { agent: { id: 'entry' } },
  )
  const aliasSnap = emitted.find(s => s.rootWorkId === 'w_alias' && s.status === 'completed')
  assert.equal(aliasSnap?.replyText, 'Handled in ticket.')
  assert.doesNotMatch(aliasSnap?.replyText ?? '', /secret note/)
  assert.equal(db.getWait('wt_alias').resolution.internalSummary, 'Internal backlog #42 secret note')
  assert.equal(db.getWait('wt_alias').resolution.externalReply, 'Handled in ticket.')
  assert.equal(rt.state.externalSessions.thr_alias.preview, 'Internal backlog #42 secret note')
  assert.equal(rt.state.externalSessions.thr_alias.pendingNotes?.length, 1)
  assert.equal(pairLogs.at(-1)?.delivered, false)

  // M4: idempotent replay of resolveExternalQuestionWait does not overwrite preview, replyText, or re-send note.
  const notesAfterFirst = notes.length
  rt.state.externalSessions.thr_alias.preview = 'kept preview'
  const replayToolRes = await resolveExternal.execute(
    { target: 'wt_alias', resolution: 'Second overwrite attempt', external_reply: 'Ignored' },
    { agent: { id: 'entry' } },
  )
  assert.match(replayToolRes, /No matching external thread or run/)
  const replayDbRes = db.resolveExternalQuestionWait({
    runId: 'run_alias', rootWorkId: 'w_alias', waitId: 'wt_alias', version: 3,
    internalSummary: 'Second overwrite attempt', externalReply: 'Ignored',
  })
  assert.equal(replayDbRes.ok, true)
  assert.equal(replayDbRes.replayed, true)
  assert.equal(replayDbRes.snapshot?.replyText, 'Handled in ticket.')
  assert.equal(notes.length, notesAfterFirst)
  assert.equal(rt.state.externalSessions.thr_alias.preview, 'kept preview')

  // M5: dsh-adapter agent/pre-step injects pendingNotes on the next external turn (new rootWorkId, 0 unread SQLite rows) and user/message clears them.
  const preStep = ctx.listeners.get('agent/pre-step')?.find(fn => String(fn).includes('extPendingNotes'))
  assert.ok(typeof preStep === 'function', 'dsh-adapter agent/pre-step listener should be registered')
  const nextTurnMsg = { content: [{ type: 'text', text: 'Next external message' }], source: { kind: 'user' } }
  const preDecision = await preStep(
    { agent: { id: 'ses_alias', capabilities: { zeroWakeNote: false } }, step: 1, messages: [nextTurnMsg], signal: AbortSignal.timeout(5000) },
    async () => ({ kind: 'enter', messages: [nextTurnMsg] }),
  )
  const injected = preDecision.messages.find(m => m?.source?.extPendingNoteKey === 'ext-resolve:wt_alias')
  assert.ok(injected, 'agent/pre-step must prepend persisted external pendingNote')
  assert.match(injected.content?.[0]?.text ?? '', /Internal backlog #42 secret note/)
  rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'ses_alias', turn: 2, source: injected.source })
  assert.equal(rt.state.externalSessions.thr_alias.pendingNotes, undefined)
  assert.equal(pairDelivered.some(p => p.from === 'entry' && p.to === 'entry' || p.id === pairLogs.at(-1)?.id), true)

  // M7: external-thread-dismiss-question requires owner route, rejects stale version/resolved wait without cancelling, and cancels valid open wait.
  cancels.length = 0
  const nonOwnerDismiss = await rt.channelCall('external-thread-dismiss-question', { threadId: 'thr_sibling', waitId: 'wt_sibling', version: 1 })
  assert.equal(nonOwnerDismiss.ok, false)
  assert.equal(nonOwnerDismiss.error?.code, 'bot/refused')
  assert.equal(cancels.length, 0)

  const staleVer = await callOwnerFetch('external-thread-dismiss-question', { threadId: 'thr_sibling', waitId: 'wt_sibling', version: 99 })
  assert.equal(staleVer.ok, false)
  assert.equal(staleVer.error?.code, 'bot/stale')
  assert.equal(cancels.length, 0)

  const staleResolved = await callOwnerFetch('external-thread-dismiss-question', { threadId: 'thr_alias', waitId: 'wt_alias', version: 3 })
  assert.equal(staleResolved.ok, false)
  assert.equal(staleResolved.error?.code, 'bot/stale')
  assert.equal(cancels.length, 0)

  // M6: cancelWorkByUser, cancel-work, and abandon-work propagate cancelExternalRun failure.
  failCancelWith = { ok: false, status: 'stopping', errors: [{ message: 'stop failed' }] }
  await assert.rejects(() => rt.cancelWorkByUser('w_sibling'), err => err.code === 'bot/unavailable')
  const cwFail = await rt.channelCall('cancel-work', { id: 'w_sibling' })
  assert.equal(cwFail.ok, false)
  assert.equal(cwFail.error?.code, 'bot/unavailable')
  const abFail = await rt.channelCall('abandon-work', { id: 'w_sibling' })
  assert.equal(abFail.ok, false)
  assert.equal(abFail.error?.code, 'bot/unavailable')

  // M7 success path once cancelExternalRun succeeds.
  failCancelWith = null
  cancels.length = 0
  const dismissOk = await callOwnerFetch('external-thread-dismiss-question', { threadId: 'thr_sibling', waitId: 'wt_sibling', version: 1 })
  assert.equal(dismissOk.ok, true)
  assert.equal(db.getWork('w_sibling').status, 'stopped')
  assert.equal(cancels.length, 1)

  // M8: stop_bot finds delegated external sub-work even when >205 newer internal works exist on worker.
  rt.state.externalSessions.thr_old_parent = {
    threadId: 'thr_old_parent', botId: 'entry', callerId: 'dave', callerName: 'Dave', threadKey: 'old-ext',
    role: 'root', rootWorkId: 'w_old_ext_root', sessionId: 'ses_old_ext_root', sessionEpoch: 1, segments: [], createdAt: 100, updatedAt: 100,
  }
  rt.externalOwners.set('ses_old_ext_root', { threadId: 'thr_old_parent', botId: 'entry', callerId: 'dave', threadKey: 'old-ext', role: 'root', rootWorkId: 'w_old_ext_root', sessionEpoch: 1, createdAt: 100 })
  db.openExternalRootWork({ runId: 'run_old_ext', rootWorkId: 'w_old_ext_root', botId: 'entry', threadId: 'thr_old_parent', logicalAddress: 'ext:thr_old_parent', sessionId: 'ses_old_ext_root', callerId: 'dave', requestId: 'req_old_ext', text: 'Old ext' })
  db.createWork({
    workId: 'w_old_ext_sub', botId: 'worker', kind: 'task', logicalAddress: 'ext:sub:w_old_ext_sub',
    originKind: 'external', rootWorkId: 'w_old_ext_root', parentWorkId: 'w_old_ext_root', status: 'queued',
  })
  for (let i = 0; i < 205; i += 1) {
    db.createWork({
      workId: `w_worker_bg_${i}`, botId: 'worker', kind: 'task', logicalAddress: `bg:${i}`,
      originKind: 'bot', rootWorkId: `w_worker_bg_${i}`, status: 'queued',
    })
  }
  const stopWorkerMsg = await stopBot.execute({ bot: 'Worker', reason: 'Stop deep external child' }, { agent: { id: 'main' } })
  assert.match(stopWorkerMsg, /1 external run/)
  assert.equal(db.getWork('w_old_ext_root').status, 'stopped')

  // L9: governanceTools and prompt sections hide external run tools from unrelated Bots and external sessions.
  const workerGov = describeBot(rt, 'worker').equipment.governanceTools
  const entryGov = describeBot(rt, 'entry').equipment.governanceTools
  const mainGov = describeBot(rt, 'main').equipment.governanceTools
  assert.equal(workerGov.includes('list_external_runs (self)'), false)
  assert.equal(entryGov.includes('list_external_runs (self)'), true)
  assert.equal(mainGov.includes('list_external_runs (all)'), true)

  const promptTextFor = (sid) => [
    ctx.sections.get('bot-team-rules')?.text({ agent: { id: sid } }) ?? '',
    ctx.sections.get('bot-identity')?.text({ agent: { id: sid } }) ?? '',
  ].join('\n')
  assert.doesNotMatch(promptTextFor('worker'), /list_external_runs|resolve_external_input|cancel_external_run/)
  assert.doesNotMatch(promptTextFor('ses_sibling'), /list_external_runs|resolve_external_input|cancel_external_run/)
  assert.match(promptTextFor('entry'), /list_external_runs[\s\S]*external_reply/)
  assert.match(promptTextFor('main'), /list_external_runs[\s\S]*external_reply/)
})
