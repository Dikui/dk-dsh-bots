import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import {
  CoordinationError,
  SCHEMA_VERSION,
  openCoordinationDb,
} from '../src/host/coordination-db.js'
import {
  SESSION_KINDS,
  liveSessionIds,
  ownershipSignature,
  resolveSession,
  resolveSessionOwnership,
} from '../src/host/bot-identity.js'
import { ownsBotJournal } from '../src/host/services.js'
import { install as installSessionFollow, SESSION_ROUTE } from '../src/host/session-follow.js'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { install as installStore } from '../src/host/store.js'
import {
  externalAddress,
  foregroundAddress,
  install as installThreads,
  logicalAddressOf,
  parseLogicalAddress,
  pushThreadPart,
  resolveLogicalSession,
  sameConversation,
  threadCurrent,
  threadCurrentOfPart,
  threadOf,
  threadOfPart,
} from '../src/host/threads.js'
import { install as installDelivery } from '../src/host/delivery.js'
import { install as installTurns } from '../src/host/turns.js'
import { install as installResume } from '../src/host/resume.js'
import { fakeContext } from './fake-ctx.js'

const tempDirs = []
after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch {}
  }
})
function tempDir(prefix = 'dsb-ext-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeCoordDb(t, opts = {}) {
  const dir = tempDir('dsb-ext-db-')
  let tick = 1_700_000_000_000
  const db = openCoordinationDb({
    home: dir,
    now: () => {
      tick += 10
      return tick
    },
    ...opts,
  })
  t.after(() => db.close())
  return { db, dir }
}

function createV4Db(dbPath) {
  const raw = new DatabaseSync(dbPath)
  raw.exec(`
    CREATE TABLE works (
      work_id TEXT PRIMARY KEY,
      work_ref TEXT UNIQUE,
      bot_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('foreground', 'task', 'room_work')),
      logical_address TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN (
        'idle', 'queued', 'running', 'waiting', 'paused', 'needs_verification', 'stopping', 'done', 'failed', 'stopped'
      )),
      priority TEXT NOT NULL DEFAULT 'background' CHECK (priority IN ('foreground', 'interactive', 'background')),
      revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
      root_work_id TEXT NOT NULL,
      parent_work_id TEXT,
      room_id TEXT,
      title TEXT,
      origin_kind TEXT,
      im_origin_json TEXT,
      api_run_id TEXT UNIQUE,
      api_idempotency_key TEXT UNIQUE,
      api_meta_json TEXT,
      visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'direct', 'room')),
      privacy_scoped INTEGER NOT NULL DEFAULT 0 CHECK (privacy_scoped IN (0, 1)),
      session_id TEXT,
      execution_kind TEXT NOT NULL DEFAULT 'dsh' CHECK (execution_kind IN ('dsh', 'local_cli')),
      workspace_dir TEXT,
      workspace_mode TEXT NOT NULL DEFAULT 'write' CHECK (workspace_mode IN ('read', 'write', 'isolated')),
      last_delivered_seq INTEGER NOT NULL DEFAULT 0,
      last_consumed_seq INTEGER NOT NULL DEFAULT 0,
      active_delivery_key TEXT,
      delivery_attempt INTEGER NOT NULL DEFAULT 0,
      active_turn INTEGER,
      claim_token TEXT,
      claim_owner TEXT,
      claimed_at INTEGER,
      claimed_revision INTEGER,
      claimed_inbox_seq INTEGER,
      claimed_from_seq INTEGER,
      progress_signature TEXT,
      stagnation_key TEXT,
      stagnation_count INTEGER NOT NULL DEFAULT 0,
      pause_reason TEXT,
      pause_detail_json TEXT,
      result_summary TEXT,
      result_ref TEXT,
      error_json TEXT,
      meta_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER
    );
    CREATE TABLE calls (
      call_id TEXT PRIMARY KEY,
      parent_work_id TEXT NOT NULL REFERENCES works(work_id),
      child_work_id TEXT NOT NULL REFERENCES works(work_id),
      caller_bot_id TEXT NOT NULL,
      callee_bot_id TEXT NOT NULL,
      return_address TEXT NOT NULL,
      visible_scope TEXT NOT NULL DEFAULT 'direct' CHECK (visible_scope IN ('private', 'direct', 'room')),
      room_id TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'failed', 'stopped')),
      delivery_status TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending', 'delivered', 'undeliverable', 'archived')),
      target_revision INTEGER NOT NULL DEFAULT 1,
      result_summary TEXT,
      result_ref TEXT,
      error_json TEXT,
      meta_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      settled_at INTEGER,
      delivered_at INTEGER
    );
    CREATE TABLE inbox (
      work_id TEXT NOT NULL REFERENCES works(work_id),
      seq INTEGER NOT NULL CHECK (seq >= 1),
      dedup_key TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('request', 'revise', 'ask', 'answer', 'result', 'note')),
      sender_address TEXT,
      sender_bot_id TEXT,
      call_id TEXT,
      wait_id TEXT,
      target_revision INTEGER,
      body_ref TEXT,
      body_preview TEXT,
      payload_json TEXT,
      read_at INTEGER,
      archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
      dsh_idempotency_key TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (work_id, seq)
    );
    CREATE TABLE waits (
      wait_id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL REFERENCES works(work_id),
      kind TEXT NOT NULL CHECK (kind IN ('call', 'ask', 'approval', 'user_question', 'secret')),
      target_id TEXT NOT NULL,
      target_work_id TEXT REFERENCES works(work_id),
      required INTEGER NOT NULL DEFAULT 1 CHECK (required IN (0, 1)),
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'cancelled')),
      resolution_json TEXT,
      meta_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      resolved_at INTEGER
    );
    CREATE TABLE ready (
      work_id TEXT PRIMARY KEY REFERENCES works(work_id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL,
      priority TEXT NOT NULL CHECK (priority IN ('foreground', 'interactive', 'background')),
      priority_rank INTEGER NOT NULL CHECK (priority_rank IN (0, 1, 2)),
      reason TEXT,
      enqueued_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO works (work_id, bot_id, kind, logical_address, status, root_work_id, origin_kind, session_id, created_at, updated_at)
      VALUES ('fg:botA', 'botA', 'foreground', 'foreground:botA', 'idle', 'fg:botA', 'foreground', 'ses_fg_a', 100, 100);
    INSERT INTO works (work_id, bot_id, kind, logical_address, status, root_work_id, parent_work_id, origin_kind, session_id, created_at, updated_at)
      VALUES ('w_legacy_task', 'botB', 'task', 'task:w_legacy_task', 'running', 'w_legacy_task', 'fg:botA', 'delegate', 'ses_task_b', 101, 101);
    INSERT INTO calls (call_id, parent_work_id, child_work_id, caller_bot_id, callee_bot_id, return_address, created_at, updated_at)
      VALUES ('c_legacy', 'fg:botA', 'w_legacy_task', 'botA', 'botB', 'foreground:botA', 102, 102);
    PRAGMA user_version = 4;
  `)
  raw.close()
}

test('store + bot-identity + services: externalOwners/externalPastOwners, conflict checks, archival, bounded cleanup, lease changes', async (t) => {
  const home = tempDir('dsb-ext-store-')
  const ctx = fakeContext()
  const archivedIds = new Set(['ses_ext_active', 'ses_ext_archived', 'ses_ext_old'])
  const unarchived = []
  ctx.workspaceRegistry = {
    get archivedSessionIds() { return [...archivedIds] },
    async unarchiveSession(id) { unarchived.push(id); archivedIds.delete(id) },
  }
  const rt = {
    ctx,
    home,
    statePath: join(home, 'state.json'),
    warn: () => {},
    autoRoomName: () => 'Room',
  }
  installStore(rt)
  installThreads(rt)

  const leaseEvents = []
  const offLease = rt.onWriteLeaseChanged(lease => leaseEvents.push(lease))
  await rt.load()
  const initialLease = rt.teamWriteLease()
  assert.equal(initialLease.access, 'locked')

  rt.state.bots.botA = { id: 'botA', name: 'Bot A', sessionId: 'ses_fg_a', segments: [], tasks: [] }
  rt.state.externalSessions.thr_active = {
    threadId: 'thr_active',
    botId: 'botA',
    callerId: 'alice',
    threadKey: 'default',
    role: 'root',
    rootWorkId: 'w_ext_1',
    sessionId: 'ses_ext_active',
    sessionEpoch: 2,
    segments: Array.from({ length: 40 }, (_, i) => ({ sessionId: i === 39 ? 'ses_ext_old' : `ses_seg_${i}` })),
    createdAt: Date.now() - 1000,
    updatedAt: Date.now(),
  }
  rt.state.externalSessions.thr_archived = {
    threadId: 'thr_archived',
    botId: 'botA',
    callerId: 'alice',
    threadKey: 'old',
    role: 'root',
    rootWorkId: 'w_ext_old',
    sessionId: 'ses_ext_archived',
    sessionEpoch: 1,
    segments: [],
    createdAt: Date.now() - 5000,
    updatedAt: Date.now() - 5000,
    archivedAt: Date.now() - 4000,
  }
  rt.state.externalSessions.thr_conflict = {
    threadId: 'thr_conflict',
    botId: 'botA',
    callerId: 'bob',
    threadKey: 'bad',
    role: 'root',
    rootWorkId: 'w_ext_bad',
    sessionId: 'ses_fg_a',
    sessionEpoch: 0,
    segments: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  // Very old archived entry should be pruned by pruneExternalSessions
  rt.state.externalSessions.thr_expired = {
    threadId: 'thr_expired',
    botId: 'botA',
    callerId: 'alice',
    threadKey: 'expired',
    role: 'root',
    rootWorkId: 'w_ext_exp',
    sessionId: 'ses_ext_expired',
    sessionEpoch: 0,
    segments: [],
    createdAt: 1,
    updatedAt: 1,
    archivedAt: 1,
  }
  // Orphan entry pointing to a deleted Bot should be pruned even without archivedAt
  rt.state.externalSessions.thr_orphan_deleted = {
    threadId: 'thr_orphan_deleted',
    botId: 'deletedBotId',
    callerId: 'alice',
    threadKey: 'orphan',
    role: 'root',
    rootWorkId: 'w_ext_orp',
    sessionId: 'ses_ext_orphan',
    sessionEpoch: 0,
    segments: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }

  assert.equal(rt.pruneExternalSessions(Date.now()), true)
  assert.equal(rt.state.externalSessions.thr_expired, undefined)
  assert.equal(rt.state.externalSessions.thr_orphan_deleted, undefined)
  assert.equal(rt.state.externalSessions.thr_active.segments.length, 32)

  // Save triggers indexSessions + restoreCurrent + epoch check
  await rt.save()
  await rt.waitForRestore()

  assert.ok(SESSION_KINDS.includes('external'))
  assert.equal(rt.externalOwners.get('ses_ext_active')?.threadId, 'thr_active')
  assert.equal(rt.externalOwners.get('ses_ext_active')?.sessionEpoch, 2)
  assert.equal(rt.externalOwners.get('ses_ext_archived'), undefined)
  assert.equal(rt.externalPastOwners.get('ses_ext_archived')?.threadId, 'thr_archived')
  assert.equal(rt.externalPastOwners.get('ses_ext_old')?.threadId, 'thr_active')
  // Conflict with foreground session MUST NOT hijack chatOwners or enter externalOwners
  assert.equal(rt.chatOwners.get('ses_fg_a'), 'botA')
  assert.equal(rt.externalOwners.get('ses_fg_a'), undefined)

  // Only active external session was restored from archive
  assert.deepEqual(unarchived, ['ses_ext_active'])
  assert.deepEqual(rt.liveExternalSessionIds('botA'), ['ses_ext_active'])
  assert.deepEqual(rt.liveExternalSessionIds('otherBot'), [])

  // bot-identity + services + store helpers
  assert.equal(ownsBotJournal(rt, 'ses_ext_active'), true)
  assert.equal(ownsBotJournal(rt, 'ses_ext_old'), true)
  assert.equal(ownsBotJournal(rt, 'ses_ext_archived'), true)
  assert.equal(ownsBotJournal(rt, 'ses_unknown'), false)

  const ownership = resolveSessionOwnership(rt, 'ses_ext_active')
  assert.equal(ownership.kind, 'external')
  assert.equal(ownership.botId, 'botA')
  assert.equal(ownership.threadId, 'thr_active')
  assert.equal(ownership.externalRole, 'root')
  assert.equal(ownership.rootWorkId, 'w_ext_1')

  const pastOwnership = resolveSessionOwnership(rt, 'ses_ext_old')
  assert.equal(pastOwnership.kind, 'past')
  assert.equal(pastOwnership.threadId, 'thr_active')

  const resolved = resolveSession(rt, 'ses_ext_active')
  assert.equal(resolved.kind, 'external')
  assert.equal(resolved.profile, 'standard')
  assert.equal(resolved.botId, 'botA')

  assert.equal(rt.selfOf('ses_ext_active'), 'botA')
  assert.equal(rt.isBotSession('ses_ext_active'), true)
  assert.equal(rt.isBotSession('ses_ext_archived'), false)
  assert.equal(rt.isTeamSession('ses_ext_active'), true)
  assert.equal(rt.isTeamSession('ses_ext_archived'), true)
  assert.ok(liveSessionIds(rt).includes('ses_ext_active'))
  assert.match(ownershipSignature(rt), /:1$/)

  // onWriteLeaseChanged compares (access, epoch, serial), not only boolean writable
  await rt.refresh()
  const nextLease = rt.teamWriteLease()
  assert.ok(leaseEvents.some(l => l && l.access === initialLease.access && l.epoch === initialLease.epoch && l.serial === initialLease.serial))
  assert.equal(nextLease.access, 'locked')
  offLease()

  // emitExternalRunChanged fans out to subscribers
  const runEvents = []
  const offRun = rt.onExternalRunChanged(s => runEvents.push(s))
  rt.emitExternalRunChanged({ runId: 'r1', stateVersion: 1 })
  offRun()
  rt.emitExternalRunChanged({ runId: 'r2', stateVersion: 2 })
  assert.deepEqual(runEvents, [{ runId: 'r1', stateVersion: 1 }])

  ctx.dispose?.()
})

test('session-follow: rejects external current, external past, and subagents whose parentSession is external', async () => {
  const handlers = new Map()
  const ctx = fakeContext()
  ctx.connection = {
    fetch: {
      register(entry) {
        handlers.set(entry.path, entry.fetch)
        return () => handlers.delete(entry.path)
      },
    },
  }
  ctx.sessionController = {
    async events() { return { records: [], hasMore: false } },
    async *follow() {},
  }
  ctx.services = {
    agents: {
      get(id) {
        if (id === 'sub_of_ext') return { session: { header: { origin: 'subagent', parentSession: 'ses_ext_1' } } }
        if (id === 'sub_of_past') return { session: { header: { origin: 'subagent', parentSession: 'ses_ext_past' } } }
        return undefined
      },
    },
  }
  const rt = {
    ctx,
    isolatedHost: true,
    chatOwners: new Map([['ses_fg', 'botA']]),
    taskOwners: new Map(),
    groupOwners: new Map(),
    roomOwners: new Map(),
    externalOwners: new Map([['ses_ext_1', { threadId: 'thr_1', botId: 'botA', role: 'root', rootWorkId: 'w_1', sessionEpoch: 0 }]]),
    externalPastOwners: new Map([['ses_ext_past', { threadId: 'thr_1', botId: 'botA', role: 'root', rootWorkId: 'w_1' }]]),
    pastOwners: new Map(),
    load: async () => {},
    roomOf: () => undefined,
    botOf: () => ({ id: 'botA' }),
  }
  installSessionFollow(rt)

  // Current external session rejected
  await assert.rejects(() => rt.sessionEndpoint('page', { sessionId: 'ses_ext_1' }), err => err.code === 'bot/refused')
  // Past external session rejected
  await assert.rejects(() => rt.sessionEndpoint('page', { sessionId: 'ses_ext_past' }), err => err.code === 'bot/refused')
  // Subagent under external parent (explicit parent) rejected
  await assert.rejects(() => rt.sessionEndpoint('page', { sessionId: 'sub_of_ext', parent: 'ses_ext_1' }), err => err.code === 'bot/refused')
  // Subagent under external parent (direct session read) rejected
  await assert.rejects(() => rt.sessionEndpoint('page', { sessionId: 'sub_of_ext' }), err => err.code === 'bot/refused')
  // Subagent under retired external parent rejected
  await assert.rejects(() => rt.sessionEndpoint('page', { sessionId: 'sub_of_past' }), err => err.code === 'bot/refused')

  // SSE route also returns 403
  const sseFetch = handlers.get(SESSION_ROUTE)
  const resp = await sseFetch(new Request('http://127.0.0.1/api/bot/session?id=ses_ext_1'))
  assert.equal(resp.status, 403)
})

test('threads: explicit externalSessions lookup, rollover increments epoch, archived returns undefined never foreground', () => {
  const bot = { id: 'botA', sessionId: 'ses_fg', segments: [{ sessionId: 'ses_fg_old' }], tasks: [] }
  const state = {
    bots: { botA: bot },
    rooms: {},
    externalSessions: {
      thr_1: {
        threadId: 'thr_1',
        botId: 'botA',
        role: 'root',
        rootWorkId: 'w_1',
        sessionId: 'ses_ext_1',
        sessionEpoch: 0,
        segments: [],
        createdAt: 100,
        updatedAt: 100,
      },
      thr_arch: {
        threadId: 'thr_arch',
        botId: 'botA',
        role: 'root',
        rootWorkId: 'w_2',
        sessionId: 'ses_ext_arch',
        sessionEpoch: 1,
        segments: [{ sessionId: 'ses_ext_arch_0' }],
        createdAt: 50,
        updatedAt: 60,
        archivedAt: 70,
      },
    },
  }

  assert.equal(externalAddress('thr_1', state.externalSessions), 'ext:thr_1')
  assert.equal(externalAddress('thr_arch', state.externalSessions), undefined)
  assert.equal(externalAddress('missing', state.externalSessions), undefined)
  assert.equal(externalAddress('', state.externalSessions), undefined)
  assert.deepEqual(parseLogicalAddress('ext:sub:w_child_1'), { kind: 'external', threadId: 'sub:w_child_1' })

  const found = threadOf(bot, 'ses_ext_1', state.externalSessions)
  assert.equal(found.thread, 'external')
  assert.equal(found.threadId, 'thr_1')
  assert.equal(threadCurrent(bot, 'ses_ext_1', state.externalSessions), 'ses_ext_1')

  // Rollover isolates external thread from desktop bot
  assert.equal(pushThreadPart(bot, 'ses_ext_1', 'ses_ext_2', { sessionId: 'ses_ext_1', endedAt: 200 }, state.externalSessions), true)
  assert.equal(bot.sessionId, 'ses_fg')
  assert.equal(bot.segments.length, 1)
  assert.equal(state.externalSessions.thr_1.sessionId, 'ses_ext_2')
  assert.equal(state.externalSessions.thr_1.sessionEpoch, 1)
  assert.equal(state.externalSessions.thr_1.segments.length, 1)

  assert.equal(threadOfPart(bot, 'ses_ext_1', state.externalSessions)?.thread, 'external')
  assert.equal(threadCurrentOfPart(bot, 'ses_ext_1', state.externalSessions), 'ses_ext_2')
  assert.equal(threadCurrentOfPart(bot, 'ses_ext_arch_0', state.externalSessions), undefined)
  assert.equal(resolveLogicalSession({ state }, 'ext:thr_1'), 'ses_ext_2')
  assert.equal(resolveLogicalSession({ state }, 'ext:thr_arch'), undefined)
  assert.equal(logicalAddressOf({ state }, 'ses_ext_2'), 'ext:thr_1')
  assert.equal(logicalAddressOf({ state }, 'ses_ext_arch_0'), undefined)
  assert.equal(sameConversation(state, 'botA', 'ses_ext_1', 'ses_ext_2'), true)
  assert.equal(sameConversation(state, 'botA', 'ses_ext_2', 'ses_fg'), false)
  assert.notEqual(logicalAddressOf({ state }, 'ses_ext_1'), foregroundAddress('botA'))
})

test('coordination-db v4->v5 migration: columns before indexes, legacy foreground->task NULL root_work_id, 1 run with 2 children', (t) => {
  const dir = tempDir('dsb-ext-mig-')
  const dbPath = join(dir, 'coordination.sqlite')
  createV4Db(dbPath)

  const db = openCoordinationDb({ path: dbPath })
  t.after(() => db.close())

  assert.equal(db.schemaVersion(), SCHEMA_VERSION)
  assert.equal(SCHEMA_VERSION, 5)

  const rawCheck = new DatabaseSync(dbPath, { readonly: true })
  t.after(() => rawCheck.close())
  assert.deepEqual(rawCheck.prepare('PRAGMA foreign_key_check').all(), [])

  // Legacy foreground -> task call keeps root_work_id = NULL
  const legacyCall = db.getCall('c_legacy')
  assert.equal(legacyCall.rootWorkId, null)

  // Open external root work: NEVER sets api_run_id
  const opened = db.openExternalRootWork({
    runId: 'run_mig_1',
    rootWorkId: 'w_ext_run_mig_1',
    botId: 'botA',
    threadId: 'thr_mig_1',
    logicalAddress: 'ext:thr_mig_1',
    sessionId: 'ses_ext_mig_1',
    callerId: 'alice',
    requestId: 'req_mig_1',
    text: 'delegate two children',
  })
  assert.equal(opened.accepted, true)
  assert.equal(opened.work.externalRunId, 'run_mig_1')
  assert.equal(opened.work.apiRunId, null)
  assert.equal(opened.work.externalStateVersion, 1)

  // Replay with same identity deduplicates; mismatched identity conflicts
  const replay = db.openExternalRootWork({
    runId: 'run_mig_1',
    rootWorkId: 'w_ext_run_mig_1',
    botId: 'botA',
    threadId: 'thr_mig_1',
    logicalAddress: 'ext:thr_mig_1',
    callerId: 'alice',
    requestId: 'req_mig_1',
    text: 'delegate two children',
  })
  assert.equal(replay.deduplicated, true)
  assert.throws(() => db.openExternalRootWork({
    runId: 'run_mig_1',
    rootWorkId: 'w_ext_run_mig_1',
    botId: 'botA',
    threadId: 'thr_mig_1',
    logicalAddress: 'ext:thr_mig_1',
    callerId: 'mallory',
    requestId: 'req_mig_1',
    text: 'tampered',
  }), err => err instanceof CoordinationError && err.code === 'coordination/conflict')

  // Child works keep external_run_id = NULL and share root_work_id
  const child1 = db.createWork({
    workId: 'w_sub_1',
    botId: 'botB',
    kind: 'task',
    logicalAddress: 'ext:sub:w_sub_1',
    parentWorkId: 'w_ext_run_mig_1',
    originKind: 'external',
    sessionId: 'ses_sub_1',
    status: 'queued',
  }).work
  const child2 = db.createWork({
    workId: 'w_sub_2',
    botId: 'botC',
    kind: 'task',
    logicalAddress: 'ext:sub:w_sub_2',
    parentWorkId: 'w_ext_run_mig_1',
    originKind: 'external',
    sessionId: 'ses_sub_2',
    status: 'queued',
  }).work
  assert.equal(child1.externalRunId, null)
  assert.equal(child2.externalRunId, null)
  assert.equal(child1.rootWorkId, 'w_ext_run_mig_1')
  assert.equal(child2.rootWorkId, 'w_ext_run_mig_1')

  // Attempting to set externalRunId on child fails closed
  assert.throws(() => db.createWork({
    workId: 'w_bad_sub',
    botId: 'botB',
    parentWorkId: 'w_ext_run_mig_1',
    originKind: 'external',
    externalRunId: 'run_mig_1',
  }), err => err instanceof CoordinationError && err.code === 'coordination/invalid_argument')

  // Calls for both children record root_work_id = w_ext_run_mig_1
  const c1 = db.createCall({ callId: 'c_sub_1', parentWorkId: 'w_ext_run_mig_1', childWorkId: 'w_sub_1', callerBotId: 'botA', calleeBotId: 'botB' })
  const c2 = db.createCall({ callId: 'c_sub_2', parentWorkId: 'w_ext_run_mig_1', childWorkId: 'w_sub_2', callerBotId: 'botA', calleeBotId: 'botC' })
  assert.equal(c1.call.rootWorkId, 'w_ext_run_mig_1')
  assert.equal(c2.call.rootWorkId, 'w_ext_run_mig_1')

  assert.equal(db.listExternalWorksByBot('botB').length, 1)
  assert.equal(db.getExternalRunSnapshots(['run_mig_1'])[0].status, 'delegating')
  assert.equal(db.listExternalRunsUpdatedSince(0).length, 1)
})

test('coordination-db stopping recovery (A3): ancestor guards block claim, sweep, reconcile, resume; tombstones reject late admit', (t) => {
  const { db } = makeCoordDb(t)

  // Tombstone before admission rejects late openExternalRootWork
  db.recordExternalCancelTombstone('run_tomb', 'w_ext_tomb')
  const blocked = db.openExternalRootWork({
    runId: 'run_tomb',
    rootWorkId: 'w_ext_tomb',
    botId: 'botA',
    threadId: 'thr_tomb',
    logicalAddress: 'ext:thr_tomb',
    callerId: 'alice',
    requestId: 'req_tomb',
    text: 'too late',
  })
  assert.equal(blocked.accepted, false)
  assert.equal(blocked.cancelled, true)

  // Stopping root with NO active_delivery_key and a queued child
  db.openExternalRootWork({
    runId: 'run_stop_1',
    rootWorkId: 'w_stop_1',
    botId: 'botA',
    threadId: 'thr_stop_1',
    logicalAddress: 'ext:thr_stop_1',
    sessionId: 'ses_stop_1',
    callerId: 'alice',
    requestId: 'req_stop_1',
    text: 'start work',
  })
  db.createWork({
    workId: 'w_stop_child',
    botId: 'botB',
    kind: 'task',
    logicalAddress: 'ext:sub:w_stop_child',
    parentWorkId: 'w_stop_1',
    originKind: 'external',
    sessionId: 'ses_stop_child',
    status: 'queued',
  })
  db.createCall({ callId: 'c_stop', parentWorkId: 'w_stop_1', childWorkId: 'w_stop_child', callerBotId: 'botA', calleeBotId: 'botB' })

  const marked = db.markExternalRootStopping('w_stop_1', { reason: 'user_cancel' })
  assert.equal(marked.marked, true)
  assert.equal(marked.snapshot.status, 'stopping')
  assert.equal(db.isExternalRootStoppingOrTerminal('w_stop_1'), true)

  // Both listExternalStoppingRoots & listInterruptedWorks find it WITHOUT active_delivery_key
  assert.equal(db.listExternalStoppingRoots().some(w => w.workId === 'w_stop_1'), true)
  assert.equal(db.listInterruptedWorks().some(w => w.workId === 'w_stop_1'), true)

  // claimReady refuses queued child under stopping root
  assert.equal(db.claimReady({ workId: 'w_stop_child' }), undefined)
  // sweepStarvedWaitingWorks refuses to restore ready or wake child
  db.sweepStarvedWaitingWorks({ reason: 'test_sweep' })
  assert.equal(db.claimReady({ workId: 'w_stop_child' }), undefined)
  // requeue / resume refuse under stopping root
  assert.equal(db.requeueInterruptedWork('w_stop_child').requeued, false)
  assert.equal(db.resumeWork('w_stop_child').resumed, false)
  // reconcileDeliveryStatus keeps root in stopping (never root=stopped while child runs)
  const rec = db.reconcileDeliveryStatus({ workId: 'w_stop_1', deliveryStatus: { status: 'not_found' } })
  assert.equal(rec.action, 'stopping')
  assert.equal(db.getWork('w_stop_1').status, 'stopping')

  // Confirming all executions stopped converges tree to stopped and releases single-active slot
  const fin = db.evaluateExternalRootTransition('w_stop_1', { confirmAllStopped: true, reason: 'confirmed' })
  assert.equal(fin.settled, true)
  assert.equal(fin.status, 'stopped')
  assert.equal(db.getWork('w_stop_child').status, 'stopped')

  // Single-active slot is released for a new run on the same thread
  const nextRun = db.openExternalRootWork({
    runId: 'run_stop_2',
    rootWorkId: 'w_stop_2',
    botId: 'botA',
    threadId: 'thr_stop_1',
    logicalAddress: 'ext:thr_stop_1',
    sessionId: 'ses_stop_1',
    callerId: 'alice',
    requestId: 'req_stop_2',
    text: 'after cancel',
  })
  assert.equal(nextRun.accepted, true)
})

test('coordination-db A4+B1: derived vs execution status, wakeable paused/failed notices, reply freshness, question wait resolution_json', (t) => {
  const { db } = makeCoordDb(t)
  db.openExternalRootWork({
    runId: 'run_eval_1',
    rootWorkId: 'w_eval_1',
    botId: 'botA',
    threadId: 'thr_eval_1',
    logicalAddress: 'ext:thr_eval_1',
    sessionId: 'ses_eval_1',
    callerId: 'alice',
    requestId: 'req_eval_1',
    text: 'analyze',
  })
  const vStart = db.getWork('w_eval_1').externalStateVersion

  // Claim root: execution status is running
  const claim1 = db.claimReady({ workId: 'w_eval_1', owner: 'test' })
  assert.equal(claim1.work.status, 'running')
  const vRunning = claim1.work.externalStateVersion
  assert.ok(vRunning > vStart)

  // Add open approval wait: derived status is waiting_approval, works.status stays running!
  const appr = db.addWait({ waitId: 'wt_appr_1', workId: 'w_eval_1', kind: 'approval', targetId: 'approval:a1', required: true })
  const updatedAppr = db.updateWaitMeta(appr.wait.waitId, { decision: 'allow', targetRevision: 3, applyProgress: 'committed' })
  assert.deepEqual(updatedAppr.meta, { decision: 'allow', targetRevision: 3, applyProgress: 'committed' })
  assert.equal(db.getWait(appr.wait.waitId).meta.applyProgress, 'committed')
  const evAppr = db.evaluateExternalRootTransition('w_eval_1')
  assert.equal(evAppr.snapshot.status, 'waiting_approval')
  assert.equal(db.getWork('w_eval_1').status, 'running')
  assert.ok(evAppr.snapshot.stateVersion > vRunning)
  db.resolveWait({ waitId: appr.wait.waitId, status: 'resolved', resolution: { decision: 'allow' }, wake: false })

  // Delegate child 1 (will enter needs_verification) and child 2 (will fail)
  db.createWork({
    workId: 'w_ec_1', botId: 'botB', kind: 'task', logicalAddress: 'ext:sub:w_ec_1',
    parentWorkId: 'w_eval_1', originKind: 'external', sessionId: 'ses_ec_1', status: 'queued',
  })
  db.createCall({ callId: 'c_ec_1', parentWorkId: 'w_eval_1', childWorkId: 'w_ec_1', callerBotId: 'botA', calleeBotId: 'botB' })
  db.createWork({
    workId: 'w_ec_2', botId: 'botC', kind: 'task', logicalAddress: 'ext:sub:w_ec_2',
    parentWorkId: 'w_eval_1', originKind: 'external', sessionId: 'ses_ec_2', status: 'queued',
  })
  db.createCall({ callId: 'c_ec_2', parentWorkId: 'w_eval_1', childWorkId: 'w_ec_2', callerBotId: 'botA', calleeBotId: 'botC' })

  // Candidate reply saved before child results arrive
  db.evaluateExternalRootTransition('w_eval_1', {
    claimToken: claim1.claimToken,
    revision: claim1.claimedRevision,
    consumedWakingSeq: claim1.claimedInboxSeq,
    replyText: 'OLD STALE DRAFT',
  })

  // Child 1 pauses with needs_verification -> parent gets deduped interrupted notice, still cannot complete!
  db.pauseWork('w_ec_1', { status: 'needs_verification', reason: 'transient_failure_after_tool_execution', detail: { toolNames: ['shell'] } })
  const notices = db.listInbox('w_eval_1', { unreadOnly: true }).filter(m => m.dedupKey === 'call:c_ec_1:interrupted')
  assert.equal(notices.length, 1)

  // Child 2 fails while child 1 is held -> failure report deduped and wakes parent even if another wait exists
  db.settleWork({ workId: 'w_ec_2', outcome: 'failed', force: true, error: { code: 'BOOM', message: 'child 2 failed' } })
  const fails = db.listInbox('w_eval_1', { unreadOnly: false }).filter(m => m.dedupKey === 'call:c_ec_2:result')
  assert.equal(fails.length, 1)

  // Root cannot finish while child 1 is needs_verification
  const blockedDone = db.evaluateExternalRootTransition('w_eval_1', { replyText: 'TRY DONE' })
  assert.equal(blockedDone.settled, false)
  assert.equal(blockedDone.snapshot.status, 'delegating')
  assert.equal(blockedDone.snapshot.pausedChildren.length, 1)

  // Cancel child 1 so tree has no non-terminal children; old candidate reply MUST be invalidated
  db.stopWork('w_ec_1', { reason: 'done_handling' })
  // Ack inbox without writing a fresh reply -> MUST NOT reuse stale draft to settle done!
  const allMsgs = db.listInbox('w_eval_1', { unreadOnly: false })
  const maxSeq = allMsgs.at(-1).seq
  const staleCheck = db.evaluateExternalRootTransition('w_eval_1', { ackThroughSeq: maxSeq })
  assert.equal(staleCheck.settled, false)
  assert.equal(staleCheck.reason, 'stale_or_missing_reply')

  // Single-active user_question wait with monotonic version + answerExternalQuestionWait
  const q1 = db.addWait({ waitId: 'wt_q1', workId: 'w_eval_1', kind: 'user_question', targetId: 'question:q1', meta: { question: 'First?' } })
  assert.equal(q1.wait.meta.version, 1)
  const q2 = db.addWait({ waitId: 'wt_q2', workId: 'w_eval_1', kind: 'user_question', targetId: 'question:q2', meta: { question: 'Second?' } })
  assert.equal(q2.wait.meta.version, 2)
  assert.equal(db.listWaits({ workId: 'w_eval_1', kind: 'user_question', status: 'open' }).length, 1)
  assert.equal(db.evaluateExternalRootTransition('w_eval_1').snapshot.status, 'needs_input')

  assert.throws(() => db.answerExternalQuestionWait({
    runId: 'run_eval_1', rootWorkId: 'w_eval_1', waitId: 'wt_q2', version: 2, callerId: 'eve', answer: 'no', opId: 'op_bad', payloadDigest: 'd1',
  }), err => err.code === 'coordination/forbidden')
  assert.throws(() => db.answerExternalQuestionWait({
    runId: 'run_eval_1', rootWorkId: 'w_eval_1', waitId: 'wt_q2', version: 1, callerId: 'alice', answer: 'stale', opId: 'op_ver', payloadDigest: 'd1',
  }), err => err.code === 'coordination/conflict')

  const ans = db.answerExternalQuestionWait({
    runId: 'run_eval_1', rootWorkId: 'w_eval_1', waitId: 'wt_q2', version: 2, callerId: 'alice', answer: 'proceed', opId: 'op_1', payloadDigest: 'dig_1',
  })
  assert.equal(ans.ok, true)
  assert.equal(ans.replayed, false)
  assert.equal(ans.wait.resolution.opId, 'op_1')
  assert.equal(ans.wait.resolution.payloadDigest, 'dig_1')
  // Idempotent replay succeeds; same opId different digest conflicts
  const ansReplay = db.answerExternalQuestionWait({
    runId: 'run_eval_1', rootWorkId: 'w_eval_1', waitId: 'wt_q2', version: 2, callerId: 'alice', answer: 'proceed', opId: 'op_1', payloadDigest: 'dig_1',
  })
  assert.equal(ansReplay.replayed, true)
  assert.throws(() => db.answerExternalQuestionWait({
    runId: 'run_eval_1', rootWorkId: 'w_eval_1', waitId: 'wt_q2', version: 2, callerId: 'alice', answer: 'other', opId: 'op_1', payloadDigest: 'dig_2',
  }), err => err.code === 'coordination/conflict')

  // Consume answer and produce fresh reply -> settles completed!
  db.yieldWork({ workId: 'w_eval_1', claimToken: claim1.claimToken, nextStatus: 'waiting' })
  const answerSeq = db.listInbox('w_eval_1', { unreadOnly: false }).at(-1).seq
  // Re-enqueue so claimFinal picks up the answer after yielding
  db.requeueInterruptedWork('w_eval_1', { reason: 'after_yield_for_answer' })
  const claimFinal = db.claimReady({ workId: 'w_eval_1', owner: 'test' })
  assert.ok(claimFinal)
  const done = db.evaluateExternalRootTransition('w_eval_1', {
    claimToken: claimFinal.claimToken,
    revision: claimFinal.claimedRevision,
    consumedWakingSeq: answerSeq,
    ackThroughSeq: answerSeq,
    replyText: 'FINAL SUMMARY',
  })
  assert.equal(done.settled, true)
  assert.equal(done.status, 'completed')
  assert.equal(done.snapshot.replyText, 'FINAL SUMMARY')
  assert.equal(db.getWork('w_eval_1').status, 'done')

  // Empty reply on another external root exits deterministically as failed
  db.openExternalRootWork({
    runId: 'run_empty_1', rootWorkId: 'w_empty_1', botId: 'botA', threadId: 'thr_eval_1',
    logicalAddress: 'ext:thr_eval_1', sessionId: 'ses_eval_1', callerId: 'alice', requestId: 'req_empty', text: 'hi',
  })
  const emptyClaim = db.claimReady({ workId: 'w_empty_1', owner: 'test' })
  const emptyRes = db.evaluateExternalRootTransition('w_empty_1', {
    claimToken: emptyClaim.claimToken,
    ackThroughSeq: emptyClaim.claimedInboxSeq,
    outcomeHint: 'empty_reply',
  })
  assert.equal(emptyRes.settled, true)
  assert.equal(emptyRes.status, 'failed')
  assert.equal(emptyRes.reason, 'empty_reply')
})

test('delivery: external ownership checks fail closed and never fall back to old SID or foreground', async (t) => {
  const { db } = makeCoordDb(t)
  db.openExternalRootWork({
    runId: 'run_del_1', rootWorkId: 'w_del_1', botId: 'botA', threadId: 'thr_del',
    logicalAddress: 'ext:thr_del', sessionId: 'ses_ext_del', callerId: 'alice', requestId: 'req_del', text: 'hi',
  })
  const delivered = []
  const rt = {
    ctx: fakeContext(),
    state: {
      bots: { botA: { id: 'botA', name: 'Bot A', sessionId: 'ses_fg_a' }, botB: { id: 'botB', name: 'Bot B', sessionId: 'ses_fg_b' } },
      rooms: {},
      exchanges: [],
      externalSessions: {
        thr_del: { threadId: 'thr_del', botId: 'botA', sessionId: 'ses_ext_del', archivedAt: undefined },
        thr_arch: { threadId: 'thr_arch', botId: 'botA', sessionId: 'ses_ext_arch', archivedAt: 100 },
      },
    },
    externalOwners: new Map([['ses_ext_del', { threadId: 'thr_del', botId: 'botA', role: 'root', rootWorkId: 'w_del_1', sessionEpoch: 0 }]]),
    externalPastOwners: new Map([['ses_ext_old', { threadId: 'thr_del', botId: 'botA', role: 'root', rootWorkId: 'w_del_1' }]]),
    existingCoordDb: () => db,
    coordDb: db,
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    chatOf: id => rt.state.bots[id]?.sessionId,
    ledger: { importer: () => {}, records: () => [], append: () => {}, written: async () => {}, hasBook: () => false },
    resolveAgent: async sid => ({ session: { id: sid }, followup: msg => delivered.push({ sid, msg }), steer: msg => delivered.push({ sid, msg }) }),
    warn: () => {},
  }
  rt.resolveLogicalSession = addr => resolveLogicalSession(rt, addr)
  installDelivery(rt)

  // Archived thread refuses delivery (never falls back to ses_fg_a)
  assert.equal(await rt.deliver({ toId: 'botA', logicalAddress: 'ext:thr_arch', text: 'nope', role: 'request', recordExchange: false }), undefined)
  // Cross-bot external address fails closed
  assert.equal(await rt.deliver({ toId: 'botB', logicalAddress: 'ext:thr_del', text: 'nope', role: 'request', recordExchange: false }), undefined)
  // Explicit old external SID fails closed
  assert.equal(await rt.deliver({ toId: 'botA', sessionId: 'ses_ext_old', logicalAddress: 'ext:thr_del', text: 'nope', role: 'request', recordExchange: false }), undefined)
  // Stopping root refuses delivery
  db.markExternalRootStopping('w_del_1')
  assert.equal(await rt.deliver({ toId: 'botA', sessionId: 'ses_ext_del', logicalAddress: 'ext:thr_del', text: 'nope', role: 'request', recordExchange: false }), undefined)
  assert.equal(delivered.length, 0)
})

test('turns + resume: stopSession/cancelExternalRun, config_proposal kept on restart, stopping recovery runs early, pendingSessionBind isolated', async (t) => {
  const { db } = makeCoordDb(t)
  const cancelledSessions = []
  let failStopFor
  const ctx = fakeContext()
  const state = {
    bots: { botA: { id: 'botA', name: 'Bot A', sessionId: 'ses_fg_a', tasks: [] } },
    rooms: {},
    secretRequests: {},
    externalSessions: {
      thr_cancel: { threadId: 'thr_cancel', botId: 'botA', role: 'root', rootWorkId: 'w_cancel', sessionId: 'ses_cancel', sessionEpoch: 0, segments: [] },
      thr_pending_gone: { threadId: 'thr_pending_gone', botId: 'botA', role: 'root', rootWorkId: 'w_bind_gone', sessionId: '', sessionEpoch: 0, segments: [], archivedAt: 100 },
    },
  }
  const rt = {
    ctx,
    home: tempDir('dsb-ext-resume-'),
    state,
    coordDb: db,
    existingCoordDb: () => db,
    load: async () => {},
    botOf: id => state.bots[id],
    roomOf: () => undefined,
    chatOf: id => state.bots[id]?.sessionId,
    chatOwners: new Map([['ses_fg_a', 'botA']]),
    externalOwners: new Map([['ses_cancel', { threadId: 'thr_cancel', botId: 'botA', role: 'root', rootWorkId: 'w_cancel', sessionEpoch: 0 }]]),
    externalPastOwners: new Map(),
    approvalsView: () => [],
    resolveAgent: async sid => ({
      id: sid,
      session: { id: sid },
      inbox: { nextStep: [], nextTurn: [] },
      cancel: () => {
        if (failStopFor === sid) throw new Error('stop_failed')
        cancelledSessions.push(sid)
      },
    }),
    emitExternalRunChanged: () => {},
    warn: () => {},
  }
  rt.resolveLogicalSession = addr => resolveLogicalSession(rt, addr)
  installTurns(rt)
  installResume(rt)

  // Open an external root with a transient tool approval wait AND a persistent config_proposal wait
  db.openExternalRootWork({
    runId: 'run_cfg', rootWorkId: 'w_cfg', botId: 'botA', threadId: 'thr_cancel',
    logicalAddress: 'ext:thr_cancel', sessionId: 'ses_cancel', callerId: 'alice', requestId: 'req_cfg', text: 'propose',
  })
  db.addWait({ waitId: 'wt_tool', workId: 'w_cfg', kind: 'approval', targetId: 'approval:t1', meta: { approvalId: 't1' } })
  db.addWait({ waitId: 'wt_prop', workId: 'w_cfg', kind: 'approval', targetId: 'config_proposal:p1', meta: { kind: 'config_proposal', proposalId: 'p1' } })

  // External pendingSessionBind whose thread is archived MUST fail cleanly, NOT bind to ses_fg_a
  db.createWork({
    workId: 'w_bind_gone',
    botId: 'botA',
    kind: 'task',
    logicalAddress: 'ext:thr_pending_gone',
    rootWorkId: 'w_bind_gone',
    originKind: 'external',
    externalRunId: 'run_bind_gone',
    sessionId: null,
    status: 'waiting',
    meta: { pendingSessionBind: true },
  })
  db.receiveMessage({
    workId: 'w_bind_gone',
    kind: 'request',
    dedupKey: 'req_bind_gone',
    senderAddress: 'ext:thr_pending_gone',
    payload: { role: 'request', text: 'do work' },
    wake: false,
  })

  // Also test cancelExternalRun with failing stopSession stays in stopping
  rt.live.set('ses_cancel', { turn: 1, since: Date.now() })
  failStopFor = 'ses_cancel'
  const failedCancel = await rt.cancelExternalRun({ runId: 'run_cfg', rootWorkId: 'w_cfg', reason: 'test_fail' })
  assert.equal(failedCancel.ok, false)
  assert.equal(failedCancel.status, 'stopping')
  assert.equal(db.getWork('w_cfg').status, 'stopping')

  // Reject mismatched expectedSessionId
  await assert.rejects(() => rt.cancelExternalRun({ runId: 'run_cfg', rootWorkId: 'w_cfg', expectedSessionId: 'ses_foreign' }), err => err.code === 'bot/conflict')

  // Boot recovery runs earliest stopping recovery (now succeeding) + keeps config_proposal wait + fails unbound external work
  failStopFor = undefined
  await rt.adoptLiveWork()

  // Stopping root converged to stopped BEFORE scheduling
  assert.equal(db.getWork('w_cfg').status, 'stopped')
  // Pending external bind did NOT bind to foreground chat ses_fg_a
  assert.equal(db.getWork('w_bind_gone').status, 'failed')
  assert.notEqual(db.getWork('w_bind_gone').sessionId, 'ses_fg_a')

  // Also verify config_proposal wait survives transient orphan approval wait cleanup on an active root
  db.openExternalRootWork({
    runId: 'run_cfg_2', rootWorkId: 'w_cfg_2', botId: 'botA', threadId: 'thr_cancel',
    logicalAddress: 'ext:thr_cancel', sessionId: 'ses_cancel', callerId: 'alice', requestId: 'req_cfg_2', text: 'keep prop',
  })
  db.addWait({ waitId: 'wt_tool_2', workId: 'w_cfg_2', kind: 'approval', targetId: 'approval:t2', meta: { approvalId: 't2' } })
  db.addWait({ waitId: 'wt_prop_2', workId: 'w_cfg_2', kind: 'approval', targetId: 'config_proposal:p2', meta: { kind: 'config_proposal', proposalId: 'p2' } })
  await rt.adoptLiveWork()
  const openPropWaits = db.listWaits({ workId: 'w_cfg_2', status: 'open' })
  assert.equal(openPropWaits.some(w => w.waitId === 'wt_prop_2'), true)
  assert.equal(openPropWaits.some(w => w.waitId === 'wt_tool_2'), false)
  // Foreground chat stopChat delegates cleanly to stopSession
  rt.live.set('ses_fg_a', { turn: 2, since: Date.now() })
  assert.equal(await rt.stopChat('botA'), true)
  assert.ok(cancelledSessions.includes('ses_fg_a'))

  // Regression (#12.1): rejected cancelExternalRun (non-external work or mismatched expectedSessionId)
  // MUST NOT poison external_cancel_tombstones.
  db.ensureForegroundWork({ botId: 'botA', sessionId: 'ses_fg_a' })
  await assert.rejects(() => rt.cancelExternalRun({ runId: 'run_not_ext', rootWorkId: 'fg:botA' }), err => err.code === 'bot/refused')
  await assert.rejects(() => rt.cancelExternalRun({ runId: 'run_cfg_2', rootWorkId: 'w_cfg_2', expectedSessionId: 'ses_wrong' }), err => err.code === 'bot/conflict')
  const rawCheck = new DatabaseSync(db.path, { readonly: true })
  assert.equal(rawCheck.prepare('SELECT 1 FROM external_cancel_tombstones WHERE run_id = ?').get('run_not_ext'), undefined)
  assert.equal(rawCheck.prepare('SELECT 1 FROM external_cancel_tombstones WHERE run_id = ?').get('run_cfg_2'), undefined)
  rawCheck.close()

  // Regression (#12.2): completed external root recovered on restart uses max(claimedInboxSeq, lastDeliveredSeq)
  // and passes ackThroughSeq so replyFresh succeeds and the inbox row is acknowledged.
  rt.queryDeliveryStatus = async () => ({ status: 'completed', consumed: true, assistantText: 'RECOVERED FINAL REPLY' })
  db.stopWork('w_cfg_2', { reason: 'free_thread' })
  db.openExternalRootWork({
    runId: 'run_rec_ok', rootWorkId: 'w_rec_ok', botId: 'botA', threadId: 'thr_cancel',
    logicalAddress: 'ext:thr_cancel', sessionId: 'ses_cancel', callerId: 'alice', requestId: 'req_rec_ok', text: 'recover me',
  })
  const recClaim = db.claimReady({ workId: 'w_rec_ok', owner: 'prev_host' })
  assert.equal(recClaim.work.lastDeliveredSeq, 0)
  assert.equal(recClaim.claimedInboxSeq, 1)
  db.beginDeliveryAttempt({ workId: 'w_rec_ok', claimToken: recClaim.claimToken, sessionId: 'ses_cancel', throughSeq: 0 })
  await rt.adoptLiveWork()
  assert.equal(db.getWork('w_rec_ok').status, 'done')
  assert.equal(db.getExternalRunSnapshots(['run_rec_ok'])[0].replyText, 'RECOVERED FINAL REPLY')
  assert.equal(db.listInbox('w_rec_ok', { unreadOnly: true, includeNotes: false }).length, 0)

  ctx.dispose?.()
})

test('handoffs answerText omits internal handback headers and hidden sub-Bot transcripts on external root works', () => {
  const works = new Map([
    ['w_ext_root', { workId: 'w_ext_root', rootWorkId: 'w_ext_root', originKind: 'external', botId: 'router' }],
    ['w_ext_sub', { workId: 'w_ext_sub', rootWorkId: 'w_ext_root', originKind: 'external', botId: 'sub' }],
    ['w_int_root', { workId: 'w_int_root', rootWorkId: 'w_int_root', originKind: 'chat', botId: 'router' }],
  ])
  const calls = new Map([
    ['w_ext_root', [{ childWorkId: 'w_ext_sub', calleeBotId: 'sub', status: 'done', resultSummary: 'INTERNAL_SUB_OUTPUT' }]],
    ['w_int_root', [{ childWorkId: 'w_ext_sub', calleeBotId: 'sub', status: 'done', resultSummary: 'INTERNAL_SUB_OUTPUT' }]],
  ])
  const rt = {
    state: { bots: { router: { id: 'router', name: 'Router' }, sub: { id: 'sub', name: 'SubBot' } }, rooms: {} },
    botOf: id => rt.state.bots[id],
    home: mkdtempSync(join(tmpdir(), 'ext-answer-text-')),
    coordDb: {
      readonly: false,
      isClosed: () => false,
      getWork: id => works.get(id),
      listCalls: ({ parentWorkId }) => calls.get(parentWorkId) ?? [],
    },
  }
  installHandoffs(rt)
  try {
    assert.equal(rt.answerText('w_ext_root', 'CLEAN_SUMMARY', 'Router'), 'CLEAN_SUMMARY')
    assert.equal(rt.answerText('w_ext_root', '', 'Router'), '')
    assert.match(rt.answerText('w_int_root', 'INTERNAL_SUMMARY', 'Router'), /\[Handed back to Router for this work\]/)
  } finally {
    rmSync(rt.home, { recursive: true, force: true })
  }
})

test('answerExternalQuestionWait supports desktop answers without callerId and enforces dual-end first-answer-wins 409', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ext-dual-ans-'))
  const db = openCoordinationDb({ path: join(dir, 'coord.db') })
  try {
    // Case 1: Desktop answers first without callerId -> external gets 409.
    db.openExternalRootWork({
      runId: 'run_dual_1',
      rootWorkId: 'w_dual_1',
      botId: 'botA',
      threadId: 'thr_dual_1',
      logicalAddress: 'ext:thr_dual_1',
      sessionId: 'ses_dual_1',
      callerId: 'alice',
      requestId: 'req_dual_1',
      text: 'Import link',
    })
    const q1 = db.addWait({
      waitId: 'wt_dual_1',
      workId: 'w_dual_1',
      kind: 'user_question',
      targetId: 'question:dual_1',
      meta: { question: 'Save link?', options: [{ label: 'Save' }, { label: 'Skip' }], version: 1 },
    })
    assert.equal(q1.wait.meta.version, 1)

    const deskFirst = db.answerExternalQuestionWait({
      runId: 'run_dual_1',
      rootWorkId: 'w_dual_1',
      waitId: 'wt_dual_1',
      version: 1,
      answeredBy: 'desktop',
      answer: 'Save',
      opId: 'desktop:op_1',
      payloadDigest: 'dig_desk_1',
    })
    assert.equal(deskFirst.ok, true)
    assert.equal(deskFirst.replayed, false)
    assert.equal(deskFirst.wait.resolution.answeredBy, 'desktop')
    assert.equal(deskFirst.wait.resolution.callerId, 'alice')
    assert.equal(deskFirst.work.status, 'queued')
    const inbox1 = db.listInbox('w_dual_1', { unreadOnly: false }).at(-1)
    assert.equal(inbox1.kind, 'answer')
    assert.equal(inbox1.payload.answeredBy, 'desktop')
    assert.equal(inbox1.payload.text, 'Save')

    assert.throws(() => db.answerExternalQuestionWait({
      runId: 'run_dual_1',
      rootWorkId: 'w_dual_1',
      waitId: 'wt_dual_1',
      version: 1,
      callerId: 'alice',
      answer: 'Skip',
      opId: 'ext:op_late',
      payloadDigest: 'dig_ext_late',
    }), err => err.code === 'coordination/conflict' && err.details?.status === 409)

    // Case 2: External answers first -> desktop gets 409.
    db.openExternalRootWork({
      runId: 'run_dual_2',
      rootWorkId: 'w_dual_2',
      botId: 'botA',
      threadId: 'thr_dual_2',
      logicalAddress: 'ext:thr_dual_2',
      sessionId: 'ses_dual_2',
      callerId: 'alice',
      requestId: 'req_dual_2',
      text: 'Second link',
    })
    db.addWait({
      waitId: 'wt_dual_2',
      workId: 'w_dual_2',
      kind: 'user_question',
      targetId: 'question:dual_2',
      meta: { question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }], version: 1 },
    })
    const extFirst = db.answerExternalQuestionWait({
      runId: 'run_dual_2',
      rootWorkId: 'w_dual_2',
      waitId: 'wt_dual_2',
      version: 1,
      callerId: 'alice',
      answer: 'Yes',
      opId: 'ext:op_1',
      payloadDigest: 'dig_ext_1',
    })
    assert.equal(extFirst.ok, true)
    assert.equal(extFirst.wait.resolution.answeredBy, 'external')
    const inbox2 = db.listInbox('w_dual_2', { unreadOnly: false }).at(-1)
    assert.equal(inbox2.payload.answeredBy, 'external')

    assert.throws(() => db.answerExternalQuestionWait({
      runId: 'run_dual_2',
      rootWorkId: 'w_dual_2',
      waitId: 'wt_dual_2',
      version: 1,
      answeredBy: 'desktop',
      answer: 'No',
      opId: 'desktop:op_late',
      payloadDigest: 'dig_desk_late',
    }), err => err.code === 'coordination/conflict' && err.details?.status === 409)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
