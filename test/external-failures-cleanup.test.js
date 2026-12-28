import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createRuntime } from '../index.js'
import { createRtBackend } from '../src/host/bots-service.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installTurns } from '../src/host/turns.js'
import { fakeContext } from './fake-ctx.js'

const tempDirs = []
after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch {}
  }
})
function tempDir(prefix = 'dsb-ext-fail-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

test('forgetFailure prunes settled/archived/past external failures when a newer turn succeeds while keeping live failures', (t) => {
  const home = tempDir('dsb-ext-fail-turns-')
  let tick = 1_700_000_000_000
  const coordDb = openCoordinationDb({ path: join(home, 'coordination.sqlite'), now: () => (tick += 100) })
  t.after(() => coordDb.close())

  // Seed external root A (failed), external root B (will complete), external root C (still active).
  coordDb.openExternalRootWork({
    runId: 'run_a',
    rootWorkId: 'w_ext_run_a',
    botId: 'b1',
    threadId: 'thr_a',
    logicalAddress: 'ext:thr_a',
    sessionId: 'ext-a',
    callerId: 'caller-1',
    requestId: 'req-a',
    text: 'run a',
  })
  coordDb.evaluateExternalRootTransition('w_ext_run_a', {
    outcomeHint: 'unrecoverable_failure',
    error: { code: 'PI_AI_ERROR', message: 'boom a' },
  })
  assert.equal(coordDb.getWork('w_ext_run_a')?.status, 'failed')

  coordDb.openExternalRootWork({
    runId: 'run_b',
    rootWorkId: 'w_ext_run_b',
    botId: 'b1',
    threadId: 'thr_b',
    logicalAddress: 'ext:thr_b',
    sessionId: 'ext-b',
    callerId: 'caller-1',
    requestId: 'req-b',
    text: 'run b',
  })
  coordDb.openExternalRootWork({
    runId: 'run_c',
    rootWorkId: 'w_ext_run_c',
    botId: 'b1',
    threadId: 'thr_c',
    logicalAddress: 'ext:thr_c',
    sessionId: 'ext-c',
    callerId: 'caller-1',
    requestId: 'req-c',
    text: 'run c',
  })

  const listeners = new Map()
  let saves = 0
  const bot = { id: 'b1', name: 'Worker', sessionId: 'dm-1', appliedModel: 'p/m' }
  const room = { id: 'r1', name: 'Ops', members: ['b1'], sessions: { b1: 'g1' } }
  const externalSessions = {
    thr_a: { threadId: 'thr_a', botId: 'b1', role: 'root', sessionId: 'ext-a', rootWorkId: 'w_ext_run_a', segments: [] },
    thr_b: { threadId: 'thr_b', botId: 'b1', role: 'root', sessionId: 'ext-b', rootWorkId: 'w_ext_run_b', segments: [] },
    thr_c: { threadId: 'thr_c', botId: 'b1', role: 'root', sessionId: 'ext-c', rootWorkId: 'w_ext_run_c', segments: [] },
    thr_seg: { threadId: 'thr_seg', botId: 'b1', role: 'root', sessionId: 'ext-seg-cur', segments: [{ sessionId: 'ext-seg-old' }] },
  }
  const externalOwners = new Map([
    ['ext-a', { threadId: 'thr_a', botId: 'b1', role: 'root', rootWorkId: 'w_ext_run_a' }],
    ['ext-b', { threadId: 'thr_b', botId: 'b1', role: 'root', rootWorkId: 'w_ext_run_b' }],
    ['ext-c', { threadId: 'thr_c', botId: 'b1', role: 'root', rootWorkId: 'w_ext_run_c' }],
  ])
  const externalPastOwners = new Map()
  const pastOwners = new Map([['past-1', { botId: 'b1' }]])
  const chatOwners = new Map([['dm-1', 'b1']])
  const groupOwners = new Map([['g1', { roomId: 'r1', botId: 'b1' }]])
  const taskOwners = new Map([['task-1', { botId: 'b1', taskId: 't1' }]])
  const rt = {
    ctx: {
      on(name, fn) {
        const list = listeners.get(name) ?? []
        list.push(fn)
        listeners.set(name, list)
      },
      get: () => undefined,
    },
    state: { bots: { b1: bot }, rooms: { r1: room }, externalSessions, questions: {}, views: {}, exchangeTurns: {} },
    chatOwners,
    groupOwners,
    taskOwners,
    pastOwners,
    externalOwners,
    externalPastOwners,
    existingCoordDb: () => coordDb,
    coordDb,
    chatOf: id => (id === 'b1' ? 'dm-1' : undefined),
    roomOf: id => (id === 'r1' ? room : undefined),
    isBotSession: id => ['dm-1', 'g1', 'task-1', 'ext-a', 'ext-b', 'ext-c'].includes(id),
    selfOf: id => (['dm-1', 'g1', 'task-1', 'ext-a', 'ext-b', 'ext-c'].includes(id) ? 'b1' : undefined),
    botOf: id => (id === 'b1' ? bot : undefined),
    noteFailure: () => {},
    userAnswered: () => {},
    save: async () => { saves += 1 },
    warn: () => {},
    switchJobs: () => [],
  }
  installTurns(rt)

  const emitEvent = (sid, event) => {
    const session = { id: sid, requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) }
    for (const fn of listeners.get('session/event') ?? []) fn(session, event)
  }

  // Record failures on ext-a (failed root), g1 (live group), dm-1 (own chat), task-1 (active task), ext-c (active ext).
  emitEvent('ext-a', { type: 'turn/start', data: { turn: 1 } })
  emitEvent('ext-a', { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'LOCAL_AGENT_BUSY', message: 'busy' } } } })
  assert.equal(bot.failures?.['ext-a']?.consecutive, 1)

  for (const sid of ['g1', 'dm-1', 'task-1', 'ext-c']) {
    emitEvent(sid, { type: 'turn/start', data: { turn: 1 } })
    emitEvent(sid, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'LOCAL_AGENT_BUSY', message: 'busy' } } } })
  }
  // Seed a past owner failure and an old external segment failure (without externalPastOwners entry).
  bot.failures['past-1'] = { turn: 1, code: 'SERVER', message: 'old past', consecutive: 1, at: Date.now() }
  bot.failures['ext-seg-old'] = { turn: 1, code: 'SERVER', message: 'old seg', consecutive: 1, at: Date.now() }

  // Newer turn in external thread B succeeds -> ext-a, past-1, ext-seg-old are pruned; live failures remain.
  emitEvent('ext-b', { type: 'turn/start', data: { turn: 1 } })
  emitEvent('ext-b', { type: 'turn/end', data: { reason: { kind: 'completed' } } })

  assert.equal(bot.failures?.['ext-a'], undefined, 'failed external root session failure must be pruned')
  assert.equal(bot.failures?.['past-1'], undefined, 'past owner failure must be pruned')
  assert.equal(bot.failures?.['ext-seg-old'], undefined, 'superseded external segment failure must be pruned')
  assert.ok(bot.failures?.g1, 'live group room session failure must be kept')
  assert.ok(bot.failures?.['dm-1'], 'live own-chat session failure must be kept')
  assert.ok(bot.failures?.['task-1'], 'active task session failure must be kept')
  assert.ok(bot.failures?.['ext-c'], 'active external thread failure must be kept')
  assert.ok(saves >= 1)

  // Now test pure undefined deletion when only stale external failure remains on a second Bot.
  const bot2 = { id: 'b2', name: 'Solo', sessionId: 'dm-2', appliedModel: 'p/m' }
  rt.state.bots.b2 = bot2
  externalSessions.thr_2a = { threadId: 'thr_2a', botId: 'b2', role: 'root', sessionId: 'ext-2a', rootWorkId: 'w_ext_run_2a', segments: [] }
  coordDb.openExternalRootWork({
    runId: 'run_2a',
    rootWorkId: 'w_ext_run_2a',
    botId: 'b2',
    threadId: 'thr_2a',
    logicalAddress: 'ext:thr_2a',
    sessionId: 'ext-2a',
    callerId: 'caller-2',
    requestId: 'req-2a',
    text: 'run 2a',
  })
  coordDb.evaluateExternalRootTransition('w_ext_run_2a', {
    outcomeHint: 'unrecoverable_failure',
    error: { code: 'PI_AI_ERROR', message: 'boom 2a' },
  })
  externalOwners.set('ext-2a', { threadId: 'thr_2a', botId: 'b2', role: 'root', rootWorkId: 'w_ext_run_2a' })
  chatOwners.set('dm-2', 'b2')
  const origChatOf = rt.chatOf
  const origIsBot = rt.isBotSession
  const origSelfOf = rt.selfOf
  const origBotOf = rt.botOf
  rt.chatOf = id => (id === 'b2' ? 'dm-2' : origChatOf(id))
  rt.isBotSession = id => id === 'dm-2' || id === 'ext-2a' || origIsBot(id)
  rt.selfOf = id => (id === 'dm-2' || id === 'ext-2a' ? 'b2' : origSelfOf(id))
  rt.botOf = id => (id === 'b2' ? bot2 : origBotOf(id))

  emitEvent('ext-2a', { type: 'turn/start', data: { turn: 1 } })
  emitEvent('ext-2a', { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'LOCAL_AGENT_BUSY', message: 'busy' } } } })
  assert.equal(bot2.failures?.['ext-2a']?.consecutive, 1)

  emitEvent('dm-2', { type: 'turn/start', data: { turn: 1 } })
  emitEvent('dm-2', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(bot2.failures, undefined, 'bot.failures should be deleted completely when empty')
})

test('archiveExternalThread clears failures for the thread session and its segments before saving', async (t) => {
  const snapshots = []
  const bot = {
    id: 'ext1',
    name: 'Ext',
    externalAccess: true,
    failures: {
      'ses-live': { turn: 2, code: 'SERVER', message: 'live fail', consecutive: 1, at: 200 },
      'ses-seg-1': { turn: 1, code: 'SERVER', message: 'seg fail', consecutive: 1, at: 100 },
      'g-live': { turn: 1, code: 'SERVER', message: 'group fail', consecutive: 1, at: 150 },
    },
  }
  const rt = {
    ctx: { on: () => () => {} },
    state: {
      revision: 1,
      mainBotIds: [],
      bots: { ext1: bot },
      rooms: { r1: { id: 'r1', members: ['ext1'], sessions: { ext1: 'g-live' } } },
      externalSessions: {
        thr_arch: {
          threadId: 'thr_arch',
          botId: 'ext1',
          role: 'root',
          sessionId: 'ses-live',
          segments: [{ sessionId: 'ses-seg-1' }, { sessionId: 'ses-live' }],
          createdAt: 1,
          updatedAt: 1,
        },
        thr_arch_clean: {
          threadId: 'thr_arch_clean',
          botId: 'ext2',
          role: 'root',
          sessionId: 'ses-2-live',
          segments: [{ sessionId: 'ses-2-seg' }],
          createdAt: 1,
          updatedAt: 1,
        },
      },
    },
    externalOwners: new Map([
      ['ses-live', { threadId: 'thr_arch', botId: 'ext1' }],
      ['ses-2-live', { threadId: 'thr_arch_clean', botId: 'ext2' }],
    ]),
    externalPastOwners: new Map(),
    groupOwners: new Map([['g-live', { roomId: 'r1', botId: 'ext1' }]]),
    load: async () => {},
    save: async () => {
      snapshots.push({
        ext1: rt.state.bots.ext1.failures ? Object.keys(rt.state.bots.ext1.failures) : undefined,
        ext2: rt.state.bots.ext2.failures ? Object.keys(rt.state.bots.ext2.failures) : undefined,
      })
    },
    readOnly: () => undefined,
    teamWriteLease: () => ({ access: 'locked', epoch: 1, serial: 1, reason: null }),
    assertTeamWriteLease: l => l,
    onWriteLeaseChanged: () => () => {},
    onExternalRunChanged: () => () => {},
    botOf: id => rt.state.bots[id],
    isMain: () => false,
    chatOf: id => `chat-${id}`,
    cachedCatalog: () => [],
    cachedDefault: () => '',
  }
  rt.state.bots.ext2 = {
    id: 'ext2',
    name: 'Ext2',
    externalAccess: true,
    failures: {
      'ses-2-live': { turn: 1, code: 'SERVER', message: 'live fail', consecutive: 1, at: 100 },
      'ses-2-seg': { turn: 1, code: 'SERVER', message: 'seg fail', consecutive: 1, at: 90 },
    },
  }
  const backend = createRtBackend(rt)
  t.after(() => backend.dispose())

  await backend.archiveExternalThread('thr_arch')
  assert.deepEqual(Object.keys(bot.failures), ['g-live'])
  assert.deepEqual(snapshots[0].ext1, ['g-live'], 'external failures must be cleared before save()')

  await backend.archiveExternalThread('thr_arch_clean')
  assert.equal(rt.state.bots.ext2.failures, undefined, 'bot.failures should be deleted when empty')
  assert.equal(snapshots[1].ext2, undefined, 'bot.failures must be deleted before save()')
})

test('startup recovery prunes stale persisted external failures with newer done work while keeping unrecovered and live failures', async (t) => {
  const home = tempDir('dsb-ext-fail-resume-')
  const db = openCoordinationDb({ path: join(home, 'coordination.sqlite'), now: () => 5000 })
  try {
    // Bot b1: failed external root (t=1000) + newer done external root (t=5000) + fresh failed external root (t=6000).
    db.openExternalRootWork({
      runId: 'run_old_fail',
      rootWorkId: 'w_ext_old_fail',
      botId: 'b1',
      threadId: 'thr_old_fail',
      logicalAddress: 'ext:thr_old_fail',
      sessionId: 'ext-old-fail',
      callerId: 'c1',
      requestId: 'r1',
      text: 'old fail',
    })
    db.evaluateExternalRootTransition('w_ext_old_fail', {
      outcomeHint: 'unrecoverable_failure',
      error: { code: 'PI_AI_ERROR', message: 'old fail' },
    })

    db.openExternalRootWork({
      runId: 'run_newer_done',
      rootWorkId: 'w_ext_newer_done',
      botId: 'b1',
      threadId: 'thr_newer_done',
      logicalAddress: 'ext:thr_newer_done',
      sessionId: 'ext-newer-done',
      callerId: 'c1',
      requestId: 'r2',
      text: 'newer done',
    })
    const doneClaim1 = db.claimReady({ workId: 'w_ext_newer_done', owner: 'test' })
    assert.ok(doneClaim1)
    {
      const { claimToken, claimedRevision: revision, claimedInboxSeq: ackThroughSeq } = doneClaim1
      db.evaluateExternalRootTransition('w_ext_newer_done', {
        claimToken,
        revision,
        ackThroughSeq,
        replyText: 'completed',
      })
    }
    assert.equal(db.getWork('w_ext_newer_done')?.status, 'done')

    db.openExternalRootWork({
      runId: 'run_fresh_fail',
      rootWorkId: 'w_ext_fresh_fail',
      botId: 'b1',
      threadId: 'thr_fresh_fail',
      logicalAddress: 'ext:thr_fresh_fail',
      sessionId: 'ext-fresh-fail',
      callerId: 'c1',
      requestId: 'r3',
      text: 'fresh fail',
    })
    db.evaluateExternalRootTransition('w_ext_fresh_fail', {
      outcomeHint: 'unrecoverable_failure',
      error: { code: 'PI_AI_ERROR', message: 'fresh fail' },
    })

    // Bot b2: only a done external root work whose failure badge stayed persisted.
    db.openExternalRootWork({
      runId: 'run_b2_done',
      rootWorkId: 'w_ext_b2_done',
      botId: 'b2',
      threadId: 'thr_b2_done',
      logicalAddress: 'ext:thr_b2_done',
      sessionId: 'ext-b2-done',
      callerId: 'c1',
      requestId: 'r4',
      text: 'b2 done',
    })
    const doneClaim2 = db.claimReady({ workId: 'w_ext_b2_done', owner: 'test' })
    assert.ok(doneClaim2)
    {
      const { claimToken, claimedRevision: revision, claimedInboxSeq: ackThroughSeq } = doneClaim2
      db.evaluateExternalRootTransition('w_ext_b2_done', {
        claimToken,
        revision,
        ackThroughSeq,
        replyText: 'done',
      })
    }
    assert.equal(db.getWork('w_ext_b2_done')?.status, 'done')

    // Bot b3: only a failed external root work with no newer done work.
    db.openExternalRootWork({
      runId: 'run_b3_fail',
      rootWorkId: 'w_ext_b3_fail',
      botId: 'b3',
      threadId: 'thr_b3_fail',
      logicalAddress: 'ext:thr_b3_fail',
      sessionId: 'ext-b3-fail',
      callerId: 'c1',
      requestId: 'r5',
      text: 'b3 fail',
    })
    db.evaluateExternalRootTransition('w_ext_b3_fail', {
      outcomeHint: 'unrecoverable_failure',
      error: { code: 'PI_AI_ERROR', message: 'b3 fail' },
    })

    // Done root whose session is listed ONLY in state.externalSessions (absent from externalOwners/externalPastOwners).
    db.openExternalRootWork({
      runId: 'run_state_only_done',
      rootWorkId: 'w_ext_state_only_done',
      botId: 'b1',
      threadId: 'thr_state_only',
      logicalAddress: 'ext:thr_state_only',
      sessionId: 'ext-state-only-done',
      callerId: 'c1',
      requestId: 'r6',
      text: 'state only done',
    })
    const doneClaim3 = db.claimReady({ workId: 'w_ext_state_only_done', owner: 'test' })
    assert.ok(doneClaim3)
    {
      const { claimToken, claimedRevision: revision, claimedInboxSeq: ackThroughSeq } = doneClaim3
      db.evaluateExternalRootTransition('w_ext_state_only_done', {
        claimToken,
        revision,
        ackThroughSeq,
        replyText: 'done',
      })
    }
    assert.equal(db.getWork('w_ext_state_only_done')?.status, 'done')
  } finally {
    db.close()
  }

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: [],
    bots: {
      b1: {
        id: 'b1',
        name: 'Bot1',
        sessionId: 'dm-1',
        externalAccess: true,
        createdAt: 1,
        failures: {
          'ext-old-fail': { turn: 1, code: 'SERVER', message: 'old', consecutive: 1, at: 1000 },
          'ext-old-seg': { turn: 1, code: 'SERVER', message: 'seg', consecutive: 1, at: 9000 },
          'ext-fresh-fail': { turn: 1, code: 'SERVER', message: 'fresh', consecutive: 1, at: 6000 },
          'dm-1': { turn: 1, code: 'SERVER', message: 'dm', consecutive: 1, at: 1000 },
          'g-1': { turn: 1, code: 'SERVER', message: 'group', consecutive: 1, at: 1000 },
        },
      },
      b2: {
        id: 'b2',
        name: 'Bot2',
        sessionId: 'dm-2',
        externalAccess: true,
        createdAt: 2,
        failures: {
          'ext-b2-done': { turn: 1, code: 'SERVER', message: 'stale done', consecutive: 1, at: 9000 },
        },
      },
      b3: {
        id: 'b3',
        name: 'Bot3',
        sessionId: 'dm-3',
        externalAccess: true,
        createdAt: 3,
        failures: {
          'ext-b3-fail': { turn: 1, code: 'SERVER', message: 'unrecovered', consecutive: 1, at: 1000 },
        },
      },
    },
    rooms: {
      r1: { id: 'r1', name: 'Room1', members: ['b1'], sessions: { b1: 'g-1' } },
    },
    externalSessions: {
      thr_old_fail: { threadId: 'thr_old_fail', botId: 'b1', role: 'root', sessionId: 'ext-old-fail', rootWorkId: 'w_ext_old_fail', segments: [{ sessionId: 'ext-old-seg' }], createdAt: 1, updatedAt: 1 },
      thr_newer_done: { threadId: 'thr_newer_done', botId: 'b1', role: 'root', sessionId: 'ext-newer-done', rootWorkId: 'w_ext_newer_done', segments: [], createdAt: 2, updatedAt: 2 },
      thr_fresh_fail: { threadId: 'thr_fresh_fail', botId: 'b1', role: 'root', sessionId: 'ext-fresh-fail', rootWorkId: 'w_ext_fresh_fail', segments: [], createdAt: 3, updatedAt: 3 },
      thr_b2_done: { threadId: 'thr_b2_done', botId: 'b2', role: 'root', sessionId: 'ext-b2-done', rootWorkId: 'w_ext_b2_done', segments: [], createdAt: 4, updatedAt: 4 },
      thr_b3_fail: { threadId: 'thr_b3_fail', botId: 'b3', role: 'root', sessionId: 'ext-b3-fail', rootWorkId: 'w_ext_b3_fail', segments: [], createdAt: 5, updatedAt: 5 },
    },
  }))

  const ctx = fakeContext()
  t.after(async () => { await ctx.dispose() })
  const rt = createRuntime(ctx, { home, memory: false })
  await rt.load()
  // Inject an external session record + superseded segment ONLY in state.externalSessions (not in owner maps).
  rt.state.externalSessions.thr_state_only = {
    threadId: 'thr_state_only',
    botId: 'b1',
    role: 'root',
    sessionId: 'ext-state-only-done',
    rootWorkId: 'w_ext_state_only_done',
    segments: [{ sessionId: 'ext-state-only-seg' }],
    createdAt: 6,
    updatedAt: 6,
  }
  rt.state.bots.b1.failures['ext-state-only-done'] = { turn: 1, code: 'SERVER', message: 'state-only done', consecutive: 1, at: 9000 }
  rt.state.bots.b1.failures['ext-state-only-seg'] = { turn: 1, code: 'SERVER', message: 'state-only seg', consecutive: 1, at: 9000 }
  assert.equal(rt.externalOwners.has('ext-state-only-done'), false)
  assert.equal(rt.externalPastOwners.has('ext-state-only-done'), false)
  assert.equal(rt.externalOwners.has('ext-state-only-seg'), false)
  assert.equal(rt.externalPastOwners.has('ext-state-only-seg'), false)
  await rt.adoptLiveWork()

  const b1Keys = Object.keys(rt.state.bots.b1.failures ?? {}).sort()
  assert.deepEqual(b1Keys, ['dm-1', 'ext-fresh-fail', 'g-1'])
  assert.equal(rt.state.bots.b2.failures, undefined)
  assert.deepEqual(Object.keys(rt.state.bots.b3.failures ?? {}), ['ext-b3-fail'])

  // Verify the healed state was persisted to disk.
  const persisted = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.deepEqual(Object.keys(persisted.bots.b1.failures ?? {}).sort(), ['dm-1', 'ext-fresh-fail', 'g-1'])
  assert.equal(persisted.bots.b2.failures, undefined)
  assert.deepEqual(Object.keys(persisted.bots.b3.failures ?? {}), ['ext-b3-fail'])
})
