import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import { install as installCoordDb, openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'

const tempDirs = []
after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch {}
  }
})

function tempDir(prefix = 'dsb-ext-cascade-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeCoordDb(t, opts = {}) {
  const dir = tempDir('dsb-ext-cascade-db-')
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

test('external root failure cascades stop to waiting ask_back child, paused child, and archives terminal member inbox', (t) => {
  const { db } = makeCoordDb(t, { busyTimeoutMs: 100 })

  db.openExternalRootWork({
    runId: 'run_w64',
    rootWorkId: 'w_ext_run_1',
    botId: 'botA',
    threadId: 'thr_w64',
    logicalAddress: 'ext:thr_w64',
    sessionId: 'ses_ext_root',
    callerId: 'alice',
    requestId: 'req_w64',
    text: 'delegate task',
  })
  db.createWork({
    workId: 'W_child',
    botId: 'botB',
    kind: 'task',
    logicalAddress: 'ext:sub:W_child',
    parentWorkId: 'w_ext_run_1',
    originKind: 'external',
    sessionId: 'ses_ext_child',
    status: 'waiting',
  })
  db.createCall({
    callId: 'c_w64',
    parentWorkId: 'w_ext_run_1',
    childWorkId: 'W_child',
    callerBotId: 'botA',
    calleeBotId: 'botB',
  })
  db.receiveMessage({
    workId: 'W_child',
    kind: 'request',
    dedupKey: 'req_child_1',
    senderAddress: 'ext:thr_w64',
    senderBotId: 'botA',
    payload: { text: 'work on it' },
    wake: false,
  })
  db.addWait({
    waitId: 'wt_ask_back',
    workId: 'W_child',
    kind: 'ask',
    targetId: 'ask:w_ext_run_1',
    targetWorkId: 'w_ext_run_1',
    required: true,
  })

  // Add a paused child to verify pausedChildren drains to empty too.
  db.createWork({
    workId: 'W_paused',
    botId: 'botC',
    kind: 'task',
    logicalAddress: 'ext:sub:W_paused',
    parentWorkId: 'w_ext_run_1',
    originKind: 'external',
    sessionId: 'ses_ext_paused',
    status: 'paused',
  })

  // Add an already-terminal member with an unread inbox row to verify cleanup.
  db.createWork({
    workId: 'W_done',
    botId: 'botD',
    kind: 'task',
    logicalAddress: 'ext:sub:W_done',
    parentWorkId: 'w_ext_run_1',
    originKind: 'external',
    sessionId: 'ses_ext_done',
    status: 'done',
  })
  db.receiveMessage({
    workId: 'W_done',
    kind: 'answer',
    dedupKey: 'ans_done_unread',
    senderAddress: 'ext:thr_w64',
    senderBotId: 'botA',
    payload: { text: 'late answer' },
    wake: false,
  })

  const ev = db.evaluateExternalRootTransition('w_ext_run_1', {
    outcomeHint: 'failed',
    error: { code: 'MODEL_CATALOG_DENIED', message: 'denied' },
  })
  assert.equal(ev.settled, true)
  assert.equal(ev.status, 'failed')

  assert.equal(db.getWork('w_ext_run_1').status, 'failed')
  assert.equal(db.getWork('W_child').status, 'stopped')
  assert.equal(db.getWork('W_paused').status, 'stopped')
  assert.equal(db.getWork('W_done').status, 'done')

  const openCalls = db.listCalls({ status: 'open' })
  assert.equal(openCalls.length, 0)
  const childCall = db.getCall('c_w64')
  assert.equal(childCall.status, 'stopped')
  assert.equal(childCall.deliveryStatus, 'archived')

  const raw = new DatabaseSync(db.path, { readonly: true })
  t.after(() => raw.close())
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM waits WHERE status = 'open'").get().n, 0)
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM inbox WHERE work_id = ? AND read_at IS NULL').get('W_child').n, 0)
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM inbox WHERE work_id = ? AND archived = 0').get('W_child').n, 0)
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM inbox WHERE work_id = ? AND (read_at IS NULL OR archived = 0)').get('W_done').n, 0)
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM inbox WHERE work_id = ? AND (read_at IS NULL OR archived = 0)').get('w_ext_run_1').n, 0)
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM inbox WHERE read_at IS NULL').get().n, 0)

  const snap = db.getExternalRunSnapshots(['run_w64'])[0]
  assert.equal(snap.status, 'failed')
  assert.equal(snap.pausedChildren.length, 0)

  const rec = db.reconcileRuntimeInvariants()
  assert.equal(rec.swept, 0)

  // Seed a historical terminal non-foreground work with an unread, unarchived inbox row.
  // reconcileRuntimeInvariants() must hit the read-only fast-path (no BEGIN IMMEDIATE),
  // leaving the row untouched, while startup sweepStarvedWaitingWorks() heals it.
  const rawWrite = new DatabaseSync(db.path)
  t.after(() => rawWrite.close())
  const histTs = 1_700_000_000_500
  rawWrite.prepare(`
    INSERT INTO works (work_id, root_work_id, bot_id, kind, logical_address, origin_kind, status, created_at, updated_at, finished_at)
    VALUES ('W_hist_term', 'W_hist_term', 'botE', 'task', 'task:W_hist_term', 'delegation', 'failed', ?, ?, ?)
  `).run(histTs, histTs, histTs)
  rawWrite.prepare(`
    INSERT INTO inbox (work_id, seq, dedup_key, kind, sender_address, sender_bot_id, body_preview, payload_json, read_at, archived, created_at)
    VALUES ('W_hist_term', 1, 'hist_req_1', 'request', 'fg:botA', 'botA', 'old request', '{}', NULL, 0, ?)
  `).run(histTs)
  rawWrite.prepare(`
    INSERT INTO inbox (work_id, seq, dedup_key, kind, sender_address, sender_bot_id, body_preview, payload_json, read_at, archived, created_at)
    VALUES ('W_hist_term', 2, 'hist_req_read', 'request', 'fg:botA', 'botA', 'consumed request', '{}', ?, 0, ?)
  `).run(histTs, histTs)

  rawWrite.exec('BEGIN IMMEDIATE')
  let fastRec
  try {
    fastRec = db.reconcileRuntimeInvariants()
  } finally {
    rawWrite.exec('ROLLBACK')
  }
  assert.deepEqual(fastRec, { swept: 0, cancelledWaits: 0, archivedCalls: 0, results: [] })
  const untouchedRow = raw.prepare('SELECT read_at, archived FROM inbox WHERE work_id = ? AND seq = 1').get('W_hist_term')
  assert.equal(untouchedRow.read_at, null)
  assert.equal(untouchedRow.archived, 0)

  db.sweepStarvedWaitingWorks()
  const healedRow = raw.prepare('SELECT read_at, archived FROM inbox WHERE work_id = ? AND seq = 1').get('W_hist_term')
  assert.notEqual(healedRow.read_at, null)
  assert.equal(healedRow.archived, 1)
  const consumedRow = raw.prepare('SELECT read_at, archived FROM inbox WHERE work_id = ? AND seq = 2').get('W_hist_term')
  assert.equal(consumedRow.read_at, histTs)
  assert.equal(consumedRow.archived, 0)
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM inbox WHERE read_at IS NULL').get().n, 0)
})

test('direct settleWork(stopped) on external root cascades stop to non-terminal descendants', (t) => {
  const { db } = makeCoordDb(t)
  db.openExternalRootWork({
    runId: 'run_direct_stop',
    rootWorkId: 'w_ext_stop_1',
    botId: 'botA',
    threadId: 'thr_direct_stop',
    logicalAddress: 'ext:thr_direct_stop',
    sessionId: 'ses_ext_stop_root',
    callerId: 'alice',
    requestId: 'req_direct_stop',
    text: 'start',
  })
  db.createWork({
    workId: 'W_stop_child',
    botId: 'botB',
    kind: 'task',
    logicalAddress: 'ext:sub:W_stop_child',
    parentWorkId: 'w_ext_stop_1',
    originKind: 'external',
    sessionId: 'ses_ext_stop_child',
    status: 'waiting',
  })
  db.createCall({
    callId: 'c_stop_1',
    parentWorkId: 'w_ext_stop_1',
    childWorkId: 'W_stop_child',
    callerBotId: 'botA',
    calleeBotId: 'botB',
  })
  db.addWait({
    waitId: 'wt_stop_ask',
    workId: 'W_stop_child',
    kind: 'ask',
    targetId: 'ask:w_ext_stop_1',
    targetWorkId: 'w_ext_stop_1',
    required: true,
  })

  const settled = db.settleWork({
    workId: 'w_ext_stop_1',
    outcome: 'stopped',
    force: true,
    summary: 'Stopped directly',
  })
  assert.equal(settled.settled, true)
  assert.equal(db.getWork('W_stop_child').status, 'stopped')
  assert.equal(db.getCall('c_stop_1').status, 'stopped')
  assert.equal(db.getCall('c_stop_1').deliveryStatus, 'archived')
  assert.equal(db.listInbox('W_stop_child', { unreadOnly: true }).length, 0)
})

test('reconcileRuntimeInvariants and sweepStarvedWaitingWorks heal historical orphan external child', (t) => {
  const { db } = makeCoordDb(t)

  db.openExternalRootWork({
    runId: 'run_hist',
    rootWorkId: 'w_ext_hist',
    botId: 'botA',
    threadId: 'thr_hist',
    logicalAddress: 'ext:thr_hist',
    sessionId: 'ses_ext_hist_root',
    callerId: 'alice',
    requestId: 'req_hist',
    text: 'historical run',
  })
  db.createWork({
    workId: 'W_hist_child',
    botId: 'botB',
    kind: 'task',
    logicalAddress: 'ext:sub:W_hist_child',
    parentWorkId: 'w_ext_hist',
    originKind: 'external',
    sessionId: 'ses_ext_hist_child',
    status: 'waiting',
  })
  db.createCall({
    callId: 'c_hist',
    parentWorkId: 'w_ext_hist',
    childWorkId: 'W_hist_child',
    callerBotId: 'botA',
    calleeBotId: 'botB',
  })
  db.addWait({
    waitId: 'wt_hist_ask',
    workId: 'W_hist_child',
    kind: 'ask',
    targetId: 'ask:w_ext_hist',
    targetWorkId: 'w_ext_hist',
    required: true,
  })

  // Rewrite rows directly to recreate the pre-fix W64 broken DB state:
  // root failed (its own request already read), child stuck waiting, call open, wait cancelled, unread answer in child inbox.
  const raw = new DatabaseSync(db.path)
  t.after(() => raw.close())
  const ts = 1_700_000_000_999
  raw.prepare("UPDATE works SET status = 'failed', finished_at = ?, updated_at = ? WHERE work_id = 'w_ext_hist'").run(ts, ts)
  raw.prepare("UPDATE inbox SET read_at = ?, archived = 1 WHERE work_id = 'w_ext_hist'").run(ts)
  raw.prepare("UPDATE waits SET status = 'cancelled', resolved_at = ?, updated_at = ? WHERE wait_id = 'wt_hist_ask'").run(ts, ts)
  raw.prepare(`
    INSERT INTO inbox (work_id, seq, dedup_key, kind, sender_address, sender_bot_id, wait_id, body_preview, payload_json, read_at, archived, created_at)
    VALUES ('W_hist_child', 1, 'ask:wt_hist_ask:target_terminal', 'answer', 'ext:thr_hist', 'botA', 'wt_hist_ask', 'Target work w_ext_hist ended (failed) before answering.', '{"targetTerminal":true}', NULL, 0, ?)
  `).run(ts)

  // Busy session skips healing during runtime reconcile.
  const skipped = db.reconcileRuntimeInvariants({ busySessionIds: new Set(['ses_ext_hist_child']) })
  assert.equal(skipped.swept, 0)
  assert.equal(db.getWork('W_hist_child').status, 'waiting')

  // Runtime reconcile heals the historical orphan when its session is not busy.
  const healed = db.reconcileRuntimeInvariants()
  assert.equal(healed.swept, 1)
  assert.equal(healed.results[0].workId, 'W_hist_child')
  assert.equal(healed.results[0].action, 'stopped_orphan_external_child')
  assert.equal(db.getWork('W_hist_child').status, 'stopped')

  const call = db.getCall('c_hist')
  assert.equal(call.status, 'stopped')
  assert.equal(call.deliveryStatus, 'archived')
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM inbox WHERE work_id = ? AND (read_at IS NULL OR archived = 0)').get('W_hist_child').n, 0)

  // Second reconcile hits the idle fast-path (no-op).
  const idleCheck = db.reconcileRuntimeInvariants()
  assert.equal(idleCheck.swept, 0)
  assert.equal(idleCheck.cancelledWaits, 0)
  assert.equal(idleCheck.archivedCalls, 0)

  // Verify hasRuntimeReconcileCandidates detects an orphan even when status is paused (no waits, calls, queued/waiting, or unread inbox).
  raw.prepare("UPDATE works SET status = 'paused' WHERE work_id = 'W_hist_child'").run()
  const pausedHealed = db.reconcileRuntimeInvariants()
  assert.equal(pausedHealed.swept, 1)
  assert.equal(db.getWork('W_hist_child').status, 'stopped')

  // Verify startup sweepStarvedWaitingWorks heals even if busySessionIds includes the child.
  raw.prepare("UPDATE works SET status = 'waiting' WHERE work_id = 'W_hist_child'").run()
  const startupHealed = db.sweepStarvedWaitingWorks({ busySessionIds: new Set(['ses_ext_hist_child']) })
  assert.equal(startupHealed.swept, 1)
  assert.equal(db.getWork('W_hist_child').status, 'stopped')
})

test('dsh-adapter stops live external child sessions on root failure and skips desktop foreground chats', async (t) => {
  const home = tempDir('dsb-ext-adapter-stop-')
  const stoppedSessions = []
  const snapshots = []
  const listeners = new Map()
  const cleanups = []
  const ctx = {
    sessionController: { capabilities: {} },
    sessions: { async flush() {} },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {}
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => cleanup?.()
    },
    get() { return undefined },
    dispose() { while (cleanups.length > 0) cleanups.pop()() },
  }
  const rt = {
    ctx,
    home,
    readOnly: () => undefined,
    warn: () => {},
    botOf: id => ({ id, name: id }),
    chatOwners: new Map([['ses_desktop_fg', 'botD']]),
    groupOwners: new Map([['ses_group_1', 'room_1']]),
    taskOwners: new Map([['ses_task_1', 'task_1']]),
    externalOwners: new Map([['ses_ext_root_live', { threadId: 'thr_live', botId: 'botA', role: 'root', rootWorkId: 'w_ext_live', sessionEpoch: 0 }]]),
    externalPastOwners: new Map(),
    resolveLogicalSession: () => undefined,
    emitExternalRunChanged: snap => snapshots.push(snap),
    stopSession: async (sid, opts) => { stoppedSessions.push({ sid, opts }) },
  }
  installCoordDb(rt)
  installAdapter(rt)
  t.after(() => {
    const db = rt.coordDb
    ctx.dispose()
    db?.close?.()
  })

  rt.coordDb.openExternalRootWork({
    runId: 'run_live_fail',
    rootWorkId: 'w_ext_live',
    botId: 'botA',
    threadId: 'thr_live',
    logicalAddress: 'ext:thr_live',
    sessionId: 'ses_ext_root_live',
    callerId: 'alice',
    requestId: 'req_live_fail',
    text: 'run',
  })
  rt.coordDb.createWork({
    workId: 'W_live_child',
    botId: 'botB',
    kind: 'task',
    logicalAddress: 'ext:sub:W_live_child',
    parentWorkId: 'w_ext_live',
    originKind: 'external',
    sessionId: 'ses_live_child',
    status: 'waiting',
  })
  rt.coordDb.createWork({
    workId: 'W_live_child_dup',
    botId: 'botB',
    kind: 'task',
    logicalAddress: 'ext:sub:W_live_child_dup',
    parentWorkId: 'w_ext_live',
    originKind: 'external',
    sessionId: 'ses_live_child',
    status: 'paused',
  })
  rt.coordDb.createWork({
    workId: 'W_done_child',
    botId: 'botC',
    kind: 'task',
    logicalAddress: 'ext:sub:W_done_child',
    parentWorkId: 'w_ext_live',
    originKind: 'external',
    sessionId: 'ses_done_child',
    status: 'done',
  })
  rt.coordDb.createWork({
    workId: 'W_fg_corrupt',
    botId: 'botD',
    kind: 'task',
    logicalAddress: 'ext:sub:W_fg_corrupt',
    parentWorkId: 'w_ext_live',
    originKind: 'external',
    sessionId: 'ses_desktop_fg',
    status: 'waiting',
  })
  rt.coordDb.createWork({
    workId: 'W_group_corrupt',
    botId: 'botE',
    kind: 'task',
    logicalAddress: 'ext:sub:W_group_corrupt',
    parentWorkId: 'w_ext_live',
    originKind: 'external',
    sessionId: 'ses_group_1',
    status: 'waiting',
  })
  rt.coordDb.createWork({
    workId: 'W_task_corrupt',
    botId: 'botF',
    kind: 'task',
    logicalAddress: 'ext:sub:W_task_corrupt',
    parentWorkId: 'w_ext_live',
    originKind: 'external',
    sessionId: 'ses_task_1',
    status: 'waiting',
  })

  // Trigger unresolvable-session failure during dispatchClaimedWork (resolveLogicalSession returns undefined).
  await rt.kickScheduler()
  await new Promise(resolve => setTimeout(resolve, 25))

  assert.equal(rt.coordDb.getWork('w_ext_live').status, 'failed')
  assert.equal(rt.coordDb.getWork('W_live_child').status, 'stopped')
  assert.equal(rt.coordDb.getWork('W_live_child_dup').status, 'stopped')
  assert.equal(rt.coordDb.getWork('W_done_child').status, 'done')
  assert.equal(rt.coordDb.getWork('W_fg_corrupt').status, 'stopped')
  assert.equal(rt.coordDb.getWork('W_group_corrupt').status, 'stopped')
  assert.equal(rt.coordDb.getWork('W_task_corrupt').status, 'stopped')
  assert.ok(snapshots.some(s => s.runId === 'run_live_fail' && s.status === 'failed'))
  assert.deepEqual(
    stoppedSessions.map(s => ({ sid: s.sid, stopJobs: s.opts?.stopJobs })),
    [{ sid: 'ses_live_child', stopJobs: true }],
  )
})
