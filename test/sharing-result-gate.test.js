// Issue 11/12: the coordination ledger's result-delivery gate. A settled child result
// (summary, resultRef, attachments and references all ride on the same inbox row) is
// visible to the receiver only while the delegation chain / targeted sharing scope still
// holds. A refused result is archived (never woken, never shown) and the wait is
// cancelled, so queued results and revocations take effect before the next delivery.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openCoordinationDb } from '../src/host/coordination-db.js'

function makeDb(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-result-gate-'))
  let tick = 1_700_000_000_000
  const db = openCoordinationDb({
    home: dir,
    now: () => {
      tick += 10
      return tick
    },
    ...opts,
  })
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  return { db, dir }
}

function settleChild(db, parent, child, { summary = 'secret project summary', resultRef = 'res-1.txt', resultMeta, callMeta } = {}) {
  const call = db.createCall({
    parentWorkId: parent.workId,
    childWorkId: child.workId,
    callerBotId: 'a',
    calleeBotId: 'b',
    ...(callMeta ? { meta: callMeta } : {}),
    initialMessage: {
      bodyPreview: 'summarize project 42',
      ...(callMeta ? { payload: { text: 'summarize project 42', sharing: callMeta.sharing } } : {}),
    },
  }).call
  const claim = db.claimReady({ workId: child.workId })
  const settled = db.settleWork({
    workId: child.workId,
    outcome: 'done',
    claimToken: claim.claimToken,
    expectedRevision: claim.claimedRevision,
    expectedInboxSeq: claim.claimedInboxSeq,
    summary,
    resultRef,
    ...(resultMeta ? { resultMeta } : {}),
  })
  assert.equal(settled.settled, true)
  return { call, settled }
}

function resultRows(db, parentWorkId) {
  return db.listInbox(parentWorkId, { includeNotes: true, limit: 200 }).filter(m => m.kind === 'result')
}

test('result delivery gate: a refused result is archived, not visible or waking the receiver', (t) => {
  let verdict = false
  const { db } = makeDb(t, {
    canDeliverResult: ({ call }) => verdict && call.calleeBotId === 'b' && call.callerBotId === 'a',
  })
  const parent = db.createWork({ botId: 'a', kind: 'task', priority: 'interactive', title: 'parent' }).work
  const child = db.createWork({ botId: 'b', kind: 'task', priority: 'interactive', title: 'child' }).work
  const { call } = settleChild(db, parent, child, {
    summary: 'the secret numbers',
    resultRef: 'secret-file.txt',
    resultMeta: { role: 'reply', replyTo: child.workId, files: [{ path: '/secret/report.pdf' }] },
  })

  // The result is archived on the parent and the wait is cancelled (no wake).
  assert.equal(db.getCall(call.callId).deliveryStatus, 'archived')
  const rows = resultRows(db, parent.workId)
  assert.equal(rows.length, 1)
  const row = rows[0]
  assert.equal(row.archived, true)
  // a refused row is archived immediately for the receiver (never unread)
  assert.notEqual(row.readAt, null)
  // the payload itself is never handed to the receiver: no summary, file, reference
  assert.equal(row.payload?.deliveryRefused, 'result delivery refused')
  assert.equal(row.payload?.deliveryRefusedReason, 'result delivery refused')
  assert.match(row.bodyPreview ?? '', /Result delivery refused/)
  assert.equal(row.bodyRef, null)
  assert.equal(row.payload?.summary, undefined)
  assert.equal(row.payload?.files, undefined)
  // the receiver was never woken
  assert.equal(db.peekReady({ botId: 'a' }).some(r => r.workId === parent.workId), false)
})

test('result delivery gate: refused summary is redacted on call row and waiting parent with 0 remaining blocking waits wakes', (t) => {
  const { db } = makeDb(t, { canDeliverResult: () => false })
  const parent = db.createWork({ botId: 'a', kind: 'task', priority: 'interactive', title: 'waiting parent' }).work
  const child = db.createWork({ botId: 'b', kind: 'task', priority: 'interactive', title: 'child' }).work
  const { call } = db.createCall({
    parentWorkId: parent.workId,
    childWorkId: child.workId,
    callerBotId: 'a',
    calleeBotId: 'b',
    required: true,
    initialMessage: { bodyPreview: 'needed answer' },
  })
  db.parkWaiting(parent.workId)
  assert.equal(db.getWork(parent.workId).status, 'waiting')
  const { claimToken, claimedRevision, claimedInboxSeq } = db.claimReady({ workId: child.workId })
  const settled = db.settleWork({
    workId: child.workId,
    outcome: 'done',
    claimToken,
    expectedRevision: claimedRevision,
    expectedInboxSeq: claimedInboxSeq,
    summary: 'must never be stored',
    resultRef: 'secret.txt',
  })
  assert.equal(settled.settled, true)
  const settledCall = db.getCall(call.callId)
  assert.equal(settledCall.resultSummary, null)
  assert.equal(settledCall.resultRef, null)
  assert.equal(settledCall.deliveryStatus, 'archived')
  const wokenParent = db.getWork(parent.workId)
  assert.notEqual(wokenParent.status, 'waiting')
  assert.equal(db.peekReady({ botId: 'a' }).some(r => r.workId === parent.workId), true)
})

test('result delivery gate: allowed result keeps its summary and result reference', (t) => {
  const { db } = makeDb(t, { canDeliverResult: () => true })
  const parent = db.createWork({ botId: 'a', kind: 'task', priority: 'interactive', title: 'parent' }).work
  const child = db.createWork({ botId: 'b', kind: 'task', priority: 'interactive', title: 'child' }).work
  const { call } = settleChild(db, parent, child, { summary: 'the allowed summary', resultRef: 'ok-1.txt' })
  assert.equal(db.getCall(call.callId).deliveryStatus, 'delivered')
  const rows = resultRows(db, parent.workId)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].archived, false)
  assert.equal(rows[0].bodyRef, 'ok-1.txt')
  assert.equal(rows[0].bodyPreview, 'the allowed summary')
  assert.equal(rows[0].payload?.deliveryRefused, undefined)
  assert.ok(db.peekReady({ botId: 'a' }).some(r => r.workId === parent.workId), 'the receiver is woken for an allowed result')
})

test('result delivery gate: a queued result is judged again when it settles (revocation during queue)', (t) => {
  let allowed = true
  const { db } = makeDb(t, { canDeliverResult: () => allowed })
  const parent = db.createWork({ botId: 'a', kind: 'task', priority: 'interactive', title: 'parent' }).work
  const child = db.createWork({ botId: 'b', kind: 'task', priority: 'background', title: 'child' }).work
  // admission passed while the rule was active…
  db.createCall({
    parentWorkId: parent.workId,
    childWorkId: child.workId,
    callerBotId: 'a',
    calleeBotId: 'b',
    initialMessage: { bodyPreview: 'queued job' },
  })
  // …then the rule is revoked before the queued work delivers its result.
  allowed = false
  const claim = db.claimReady({ workId: child.workId })
  const settled = db.settleWork({
    workId: child.workId,
    outcome: 'done',
    claimToken: claim.claimToken,
    expectedRevision: claim.claimedRevision,
    expectedInboxSeq: claim.claimedInboxSeq,
    summary: 'late secret',
    resultRef: 'late-secret.txt',
  })
  assert.equal(settled.settled, true)
  const rows = resultRows(db, parent.workId)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].archived, true)
  assert.equal(rows[0].payload?.deliveryRefused, 'result delivery refused')
  assert.equal(rows[0].bodyRef, null)
  assert.equal(db.peekReady({ botId: 'a' }).some(r => r.workId === parent.workId), false)
})

test('result delivery gate: a throwing predicate fails closed (refused)', (t) => {
  const { db } = makeDb(t, {
    canDeliverResult: () => {
      throw new Error('policy store unavailable')
    },
  })
  const parent = db.createWork({ botId: 'a', kind: 'task', priority: 'interactive', title: 'parent' }).work
  const child = db.createWork({ botId: 'b', kind: 'task', priority: 'interactive', title: 'child' }).work
  settleChild(db, parent, child, { summary: 'must not leak' })
  const rows = resultRows(db, parent.workId)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].archived, true)
  assert.match(rows[0].payload?.deliveryRefusedReason ?? '', /could not be verified/)
  assert.equal(rows[0].bodyRef, null)
})

// The ledger must hand the host predicate the receiving work id (failure to pass it
// let a missing id slip past the final gate).
test('result delivery gate: payload carries workId (delivering child) and parentWorkId', (t) => {
  const seen = []
  const { db } = makeDb(t, {
    canDeliverResult: (payload) => {
      seen.push(payload)
      return true
    },
  })
  const parent = db.createWork({ botId: 'a', kind: 'task', priority: 'interactive', title: 'parent' }).work
  const child = db.createWork({ botId: 'b', kind: 'task', priority: 'interactive', title: 'child' }).work
  settleChild(db, parent, child, { summary: 'ok' })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].workId, child.workId, 'workId is the delivering (child) work row')
  assert.equal(seen[0].parentWorkId, parent.workId)
})

// #3965 report-back reparenting moves a result onto the caller's foreground inbox, which
// is a delivery of its own: the final gate must judge it again (it is not inherited from
// the original parent row) and a refused report never reaches the foreground.
function reportBackDb(db) {
  const fg = db.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-a' }).work
  const parent = db.createWork({ botId: 'botA', kind: 'task', logicalAddress: 'bot:botA:delegated', title: 'delegated turn' }).work
  const child = db.createWork({
    botId: 'botA',
    kind: 'room_work',
    logicalAddress: 'room-report:r1:rep-1',
    originKind: 'group_report',
    status: 'waiting',
    title: 'Group report',
    meta: { kind: 'room_report' },
  }).work
  const { call } = db.createCall({
    callId: 'call-rep-1',
    parentWorkId: parent.workId,
    childWorkId: child.workId,
    callerBotId: 'botA',
    calleeBotId: 'botA',
    meta: { kind: 'room_report', reportId: 'rep-1', roomId: 'r1', role: 'report' },
  })
  db.settleWork({ workId: parent.workId, outcome: 'stopped', force: true, summary: 'caller cancelled' })
  return { fg, parent, child, call }
}

const settleReport = (db, child, outcome = 'done') => db.settleWork({
  workId: child.workId,
  outcome,
  force: true,
  summary: 'Group replies arrived',
  resultMeta: { role: 'report', renderedText: '[Group chat "Ops"]\nWriter: done' },
  reparentReportToForeground: true,
})

test('reparent: a refused report-back result is not moved onto the foreground', (t) => {
  const { db } = makeDb(t, { canDeliverResult: () => false })
  const { fg, parent, child, call } = reportBackDb(db)
  const settled = settleReport(db, child)
  assert.equal(settled.settled, true)
  const parentRows = resultRows(db, parent.workId)
  assert.equal(parentRows.length, 1)
  assert.equal(parentRows[0].archived, true)
  assert.equal(db.listInbox(fg.workId).length, 0, 'no result copy reaches the foreground')
  assert.equal(db.getCall(call.callId).deliveryStatus, 'archived')
})

test('reparent: an allowed report-back result is moved onto the foreground through the gate', (t) => {
  let allowed = true
  const seen = []
  const { db } = makeDb(t, {
    canDeliverResult: (payload) => {
      seen.push(payload)
      return allowed
    },
  })
  const { fg, parent, child } = reportBackDb(db)
  const settled = settleReport(db, child)
  assert.equal(settled.settled, true)
  const fgRows = resultRows(db, fg.workId)
  assert.equal(fgRows.length, 1)
  assert.equal(fgRows[0].payload?.reparentedFrom, parent.workId)
  assert.equal(fgRows[0].archived, false)
  // The gate judged the delivery for the parent row and once more for the reparented row.
  assert.ok(seen.some(payload => payload.workId === child.workId), 'the gate received the delivering work id')
  assert.ok(seen.some(payload => payload.parentWorkId === parent.workId), 'the gate received the receiving work id')
})

test('reparent: the reparent delivery is judged on the foreground inbox, independently of the original row (zombie path)', (t) => {
  // A report result already parked unread on the settling work (the zombie path) is
  // re-anchored onto the caller's live foreground when that work settles — and that
  // second delivery must pass the final gate on its own.
  const verdicts = []
  const { db } = makeDb(t, { canDeliverResult: (payload) => verdicts.push(payload) })
  const fg = db.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-a' }).work
  const parent = db.createWork({ botId: 'botA', kind: 'task', logicalAddress: 'bot:botA:delegated', title: 'delegated turn' }).work
  const child = db.createWork({
    botId: 'botA',
    kind: 'room_work',
    logicalAddress: 'room-report:r1:rep-1',
    originKind: 'group_report',
    status: 'waiting',
    title: 'Group report',
    meta: { kind: 'room_report' },
  }).work
  const { call } = db.createCall({
    callId: 'call-rep-1',
    parentWorkId: parent.workId,
    childWorkId: child.workId,
    callerBotId: 'botA',
    calleeBotId: 'botA',
    meta: { kind: 'room_report', reportId: 'rep-1', roomId: 'r1', role: 'report' },
  })
  // A report result parked on the parent (delivered earlier, unread) before the parent settles.
  db.receiveMessage({
    workId: parent.workId,
    kind: 'result',
    dedupKey: `call:${call.callId}:result`,
    senderAddress: 'room-report:r1:rep-1',
    senderBotId: 'botA',
    callId: call.callId,
    bodyPreview: 'parked report',
    payload: { role: 'report', replyTo: child.workId },
    wake: false,
  })
  db.settleWork({ workId: parent.workId, outcome: 'stopped', force: true, summary: 'stopped' })
  // The parent's settlement parks the result and may re-anchor it onto the foreground.
  const fgRows = resultRows(db, fg.workId)
  // Whether or not the parent settlement already re-anchored, the gate must have judged
  // every delivery that reached an inbox; a foreground copy must be a judged delivery.
  for (const payload of verdicts) assert.ok(payload.workId, 'every gated delivery carries a receiving work id')
  assert.ok(verdicts.length >= 1, 'at least the parked/delivered result is judged')
  if (fgRows.length > 0) assert.ok(verdicts.length >= 2, 'the foreground copy is judged separately')
})

test('reparent: zombie report result is not re-anchored onto the foreground when the gate refuses it', (t) => {
  const { db } = makeDb(t, { canDeliverResult: () => false })
  const fg = db.ensureForegroundWork({ botId: 'botA', sessionId: 'sess-a' }).work
  const parent = db.createWork({ botId: 'botA', kind: 'task', logicalAddress: 'bot:botA:delegated', title: 'delegated turn' }).work
  const child = db.createWork({
    botId: 'botA',
    kind: 'room_work',
    logicalAddress: 'room-report:r1:rep-1',
    originKind: 'group_report',
    status: 'waiting',
    title: 'Group report',
    meta: { kind: 'room_report' },
  }).work
  const { call } = db.createCall({
    callId: 'call-rep-1',
    parentWorkId: parent.workId,
    childWorkId: child.workId,
    callerBotId: 'botA',
    calleeBotId: 'botA',
    meta: { kind: 'room_report', reportId: 'rep-1', roomId: 'r1', role: 'report' },
  })
  db.receiveMessage({
    workId: parent.workId,
    kind: 'result',
    dedupKey: `call:${call.callId}:result`,
    senderAddress: 'room-report:r1:rep-1',
    senderBotId: 'botA',
    callId: call.callId,
    bodyPreview: 'parked report',
    payload: { role: 'report', replyTo: child.workId },
    wake: false,
  })
  db.settleWork({ workId: parent.workId, outcome: 'stopped', force: true, summary: 'stopped' })
  const fgRows = resultRows(db, fg.workId).filter(row => row.payload?.reparentedFrom !== undefined)
  assert.equal(fgRows.length, 0, 'a refused parked report is never re-anchored onto the foreground')
  const parked = resultRows(db, parent.workId)
  assert.equal(parked.length, 1)
  assert.equal(parked[0].archived, true)
})

// Real runtime wiring: createRuntime + rt.coordDb.settleWork drives the actual host
// predicate (rt.canDeliverWorkResult -> canDeliverWorkResult) with the ledger's payload.
// A delegation admitted while allowed is delivered even when permissions differ; once
// a hard invariant (deleting Bot / external Main Bot / non-isolated chat) fails, settlement is refused.
test('real runtime: cross-permission result delivers; invariant failure mid-flight refuses the result', async (t) => {
  const { createRuntime } = await import('../index.js')
  const { fakeContext } = await import('./fake-ctx.js')
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const home = mkdtempSync(join(tmpdir(), 'dsb-real-gate-'))
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  const mk = (over = {}) => ({
    version: 1, mainBotIds: [], workspaceId: 'w1',
    bots: {
      a: { id: 'a', name: 'Alpha', role: 'Dev', sessionId: 'dm-a', createdAt: 1, capabilities: ['mcp1'] },
      b: { id: 'b', name: 'Bravo', role: 'Dev', sessionId: 'dm-b', createdAt: 2, capabilities: ['mcp1'] },
    },
    capabilities: { items: { mcp1: { kind: 'mcp', account: 'acc-1' } } },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, works: {}, questions: {}, views: {}, prefs: {}, revision: 0,
    ...over,
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify(mk()))
  const ctx = fakeContext()
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => ({ id: 'w1', path: workDir }), list: () => [{ id: 'w1', path: workDir }], resolveByPath: async () => undefined, create: async p => ({ id: 'w1', path: p }), archiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async () => ({ agent: undefined }), selectModel: async () => {}, prompt: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => true },
  })
  ctx.connection.fetch.register = () => () => {}
  const rt = createRuntime(ctx, { home })
  await rt.load()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  assert.equal(typeof rt.canDeliverWorkResult, 'function')
  assert.equal(typeof rt.delegationResultRefusal, 'function')

  // Delegate through the real hand-off layer while both Bots have equal permissions.
  const parent = rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'dm-a' }).work
  const opened = rt.openWork('Do the task', { from: 'a', to: 'b', parent: parent.workId })
  const childId = opened.id ?? opened.workId
  const call = rt.coordDb.listCalls({ childWorkId: childId, limit: 1 })[0]
  assert.equal(call.callerBotId, 'a')
  assert.equal(call.calleeBotId, 'b')

  // Same permissions: settlement delivers the result to the parent inbox.
  rt.coordDb.settleWork({ workId: childId, outcome: 'done', force: true, summary: 'result text', resultRef: 'r1.txt' })
  let rows = rt.coordDb.listInbox(parent.workId, { includeNotes: true, limit: 50 }).filter(m => m.kind === 'result')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].bodyPreview, 'result text')
  assert.equal(rows[0].payload?.deliveryRefused, undefined)
  assert.equal(rt.coordDb.getCall(call.callId).deliveryStatus, 'delivered')

  // Cross-permission delegation: the caller loses its shared MCP capability before settlement,
  // and delivery still succeeds when no topology rule blocks it.
  const openedCross = rt.openWork('Do the cross-permission task', { from: 'a', to: 'b', parent: parent.workId })
  const childIdCross = openedCross.id ?? openedCross.workId
  rt.state.bots.a.capabilities = []
  const callCross = rt.coordDb.listCalls({ childWorkId: childIdCross, limit: 1 })[0]
  const settledCross = rt.coordDb.settleWork({ workId: childIdCross, outcome: 'done', force: true, summary: 'cross text', resultRef: 'r-cross.txt' })
  assert.equal(settledCross.settled, true)
  assert.equal(rt.coordDb.getCall(callCross.callId).deliveryStatus, 'delivered')

  // A third delegation; if the callee becomes deleting before settlement, delivery is refused and archived.
  const opened2 = rt.openWork('Do the other task', { from: 'a', to: 'b', parent: parent.workId })
  const childId2 = opened2.id ?? opened2.workId
  rt.deletingBots.add('b')
  const call2 = rt.coordDb.listCalls({ childWorkId: childId2, limit: 1 })[0]
  const settled2 = rt.coordDb.settleWork({ workId: childId2, outcome: 'done', force: true, summary: 'secret text', resultRef: 'r2.txt' })
  rt.deletingBots.delete('b')
  assert.equal(settled2.settled, true)
  rows = rt.coordDb.listInbox(parent.workId, { includeNotes: true, limit: 50 }).filter(m => m.kind === 'result' && m.payload?.outcome === 'done')
  assert.equal(rt.coordDb.getCall(call2.callId).deliveryStatus, 'archived')
  assert.equal(rt.coordDb.listInbox(parent.workId, { includeNotes: true, limit: 100 }).some(m => m.bodyPreview === 'secret text' && m.archived === false), false, 'the refused result never lands unread on the parent')
})

// Real runtime: a predicate payload without workId is refused (host predicate is fail
// closed), and a real reparent onto the foreground is judged by the same real predicate.
test('real runtime: delegationResultRefusal fails closed without workId and reparent is gated', async (t) => {
  const { createRuntime } = await import('../index.js')
  const { fakeContext } = await import('./fake-ctx.js')
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const home = mkdtempSync(join(tmpdir(), 'dsb-real-gate2-'))
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  const team = {
    version: 1, mainBotIds: [], workspaceId: 'w1',
    bots: {
      a: { id: 'a', name: 'Alpha', role: 'Dev', sessionId: 'dm-a', createdAt: 1, capabilities: ['mcp1'] },
      b: { id: 'b', name: 'Bravo', role: 'Dev', sessionId: 'dm-b', createdAt: 2, capabilities: ['mcp1'] },
    },
    capabilities: { items: { mcp1: { kind: 'mcp', account: 'acc-1' } } },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, works: {}, questions: {}, views: {}, prefs: {}, revision: 0,
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext()
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => ({ id: 'w1', path: workDir }), list: () => [{ id: 'w1', path: workDir }], resolveByPath: async () => undefined, create: async p => ({ id: 'w1', path: p }), archiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async () => ({ agent: undefined }), selectModel: async () => {}, prompt: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => true },
  })
  ctx.connection.fetch.register = () => () => {}
  const rt = createRuntime(ctx, { home })
  await rt.load()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  assert.equal(rt.canDeliverWorkResult({}), false)
  assert.equal(typeof rt.delegationResultRefusal({}), 'string')
  assert.equal(rt.canDeliverWorkResult(undefined), false)
  // A ledger payload that names a work row that does not exist, or a work with no call
  // edge, is unverifiable and refused (never a silent pass).
  assert.equal(rt.canDeliverWorkResult({ workId: 'w_missing_row' }), false)
  assert.equal(typeof rt.delegationResultRefusal({ workId: 'w_missing_row' }), 'string')
  const orphan = rt.coordDb.createWork({ botId: 'b', kind: 'task', priority: 'background', title: 'orphan' }).work
  assert.equal(rt.canDeliverWorkResult({ workId: orphan.workId }), false)
  assert.equal(typeof rt.delegationResultRefusal({ workId: orphan.workId }), 'string')

  // Reparent path through the real predicate: a terminal A work holds a room report call
  // from B; call.meta.sharing is invalid so B's result is refused and never moved to A's chat.
  const aFg = rt.coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'dm-a' }).work
  const parent = rt.coordDb.createWork({ botId: 'a', kind: 'task', logicalAddress: 'bot:a:delegated', title: 'delegated turn' }).work
  const child = rt.coordDb.createWork({ botId: 'b', kind: 'room_work', originKind: 'group_report', status: 'waiting', title: 'Group report', meta: { kind: 'room_report' } }).work
  const { call } = rt.coordDb.createCall({
    callId: 'call-real-rep',
    parentWorkId: parent.workId,
    childWorkId: child.workId,
    callerBotId: 'a',
    calleeBotId: 'b',
    meta: { kind: 'room_report', reportId: 'rep-real', roomId: 'r1', role: 'report', sharing: { dataKind: 'project' } },
  })
  rt.coordDb.settleWork({ workId: parent.workId, outcome: 'stopped', force: true, summary: 'stopped' })
  const settled = rt.coordDb.settleWork({
    workId: child.workId,
    outcome: 'done',
    force: true,
    summary: 'replies',
    resultMeta: { role: 'report', renderedText: 'replies' },
    reparentReportToForeground: true,
  })
  assert.equal(settled.settled, true)
  assert.equal(rt.coordDb.getCall(call.callId).deliveryStatus, 'archived')
  assert.equal(rt.coordDb.listInbox(aFg.workId).filter(m => m.kind === 'result').length, 0, 'refused report never reaches the foreground chat')
})
