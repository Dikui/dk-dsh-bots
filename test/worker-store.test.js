import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createWorkerStore, DEFAULT_CONCURRENCY_LIMIT } from '../src/host/worker-store.js'

const BOT = 'bot-a'
const OTHER = 'bot-b'
const CWD = '/tmp/worker-store-fixture'
const ITEM_KEYS = ['botId', 'createdAt', 'id', 'status', 'title', 'updatedAt']
const WORKER_KEYS = ['botId', 'createdAt', 'cwd', 'id', 'itemId', 'mode', 'model', 'sessionId', 'status', 'title', 'updatedAt']
const RUN_KEYS = ['botId', 'createdAt', 'id', 'prompt', 'result', 'status', 'updatedAt', 'workerId']

function tempFile(t, file = 'worker-store.sqlite') {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-worker-store-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, path: join(dir, file) }
}

function openStore(t, path) {
  const store = createWorkerStore(path)
  t.after(() => store.close())
  return store
}

function create(store, botId = BOT, overrides = {}) {
  return store.command(botId, {
    action: 'create',
    title: 'Fix the build',
    prompt: 'Run the suite and fix failures',
    cwd: CWD,
    ...overrides,
  })
}

function send(store, workerId, prompt, extra = {}, botId = BOT) {
  return store.command(botId, { action: 'send', workerId, prompt, ...extra })
}

function finish(store, runId, status, result = null, botId = BOT) {
  return store.finish(botId, runId, status, result)
}

function rejects(fn, code) {
  assert.throws(fn, error => {
    assert.equal(error.code, code)
    return true
  })
}

test('create returns linked flat records and snapshot exposes rows, defaults and limit', t => {
  const { path } = tempFile(t)
  const store = openStore(t, path)

  assert.deepEqual(store.snapshot(BOT), { items: [], workers: [], runs: [], limit: DEFAULT_CONCURRENCY_LIMIT })
  assert.equal(DEFAULT_CONCURRENCY_LIMIT, 3)

  const created = create(store, BOT, { title: '  Ship it  ' })
  assert.deepEqual(Object.keys(created.worker).sort(), WORKER_KEYS)
  assert.deepEqual(Object.keys(created.item).sort(), ITEM_KEYS)
  assert.deepEqual(Object.keys(created.run).sort(), RUN_KEYS)
  assert.equal(created.worker.status, 'queued')
  assert.equal(created.worker.itemId, created.item.id)
  assert.equal(created.worker.title, '  Ship it  ')
  assert.equal(created.worker.cwd, CWD)
  assert.equal(created.worker.mode, 'read')
  assert.equal(created.worker.model, null)
  assert.equal(created.worker.sessionId, null)
  assert.equal(created.item.botId, BOT)
  assert.equal(created.item.title, '  Ship it  ')
  assert.equal(created.item.status, 'open')
  assert.equal(created.run.workerId, created.worker.id)
  assert.equal(created.run.botId, BOT)
  assert.equal(created.run.status, 'queued')
  assert.equal(created.run.prompt, 'Run the suite and fix failures')
  assert.equal(created.run.result, null)
  for (const row of Object.values(created)) {
    assert.ok(Number.isInteger(row.createdAt) && row.createdAt > 0)
    assert.ok(Number.isInteger(row.updatedAt) && row.updatedAt >= row.createdAt)
    assert.ok(row.id.length > 0)
  }

  const snapshot = store.snapshot(BOT)
  assert.deepEqual(snapshot, {
    items: [created.item],
    workers: [created.worker],
    runs: [created.run],
    limit: 3,
  })
  // Returned rows are plain detached copies, not live references into the store.
  snapshot.workers[0].status = 'tampered'
  assert.equal(store.snapshot(BOT).workers[0].status, 'queued')
})

test('create attaches to an existing item, isolates bots and validates before mutating', t => {
  const { path } = tempFile(t)
  const store = openStore(t, path)
  const first = create(store, BOT, { title: 'Original title', model: 'deepseek-chat' })
  assert.equal(first.worker.model, 'deepseek-chat')

  const second = create(store, BOT, {
    title: 'Second worker title',
    prompt: 'Write the docs',
    mode: 'write',
    itemId: first.item.id,
  })
  assert.equal(second.item.id, first.item.id)
  assert.equal(second.item.title, 'Original title')
  assert.equal(second.worker.title, 'Second worker title')
  assert.equal(second.worker.itemId, first.item.id)
  assert.equal(second.worker.mode, 'write')
  assert.equal(second.worker.model, null)

  let snapshot = store.snapshot(BOT)
  assert.equal(snapshot.items.length, 1)
  assert.deepEqual(snapshot.workers.map(worker => worker.id), [first.worker.id, second.worker.id])
  assert.deepEqual(snapshot.runs.map(run => run.id), [first.run.id, second.run.id])
  assert.deepEqual(store.snapshot(OTHER), { items: [], workers: [], runs: [], limit: 3 })

  // Another bot can neither see nor attach to these records.
  rejects(() => create(store, OTHER, { itemId: first.item.id }), 'NOT_FOUND')
  rejects(() => send(store, first.worker.id, 'hijack', {}, OTHER), 'NOT_FOUND')
  rejects(() => store.command(OTHER, { action: 'pause', workerId: first.worker.id }), 'NOT_FOUND')
  rejects(() => store.command(OTHER, { action: 'resume', workerId: second.worker.id }), 'NOT_FOUND')
  rejects(() => store.command(OTHER, { action: 'stop', workerId: second.worker.id }), 'NOT_FOUND')
  rejects(() => store.command(OTHER, { action: 'delete', workerId: second.worker.id }), 'NOT_FOUND')
  rejects(() => store.command(OTHER, { action: 'close', itemId: first.item.id }), 'NOT_FOUND')
  rejects(() => store.bind(OTHER, first.worker.id, 'session-x'), 'NOT_FOUND')
  rejects(() => store.finish(OTHER, first.run.id, 'completed', 'done'), 'NOT_FOUND')
  assert.deepEqual(store.snapshot(BOT), snapshot)
  assert.deepEqual(store.snapshot(OTHER), { items: [], workers: [], runs: [], limit: 3 })

  // Missing options and malformed commands fail cleanly without writes.
  for (const bad of [
    { action: 'create', prompt: 'p', cwd: CWD },
    { action: 'create', title: 't', cwd: CWD },
    { action: 'create', title: 't', prompt: 'p' },
    { action: 'create', title: '   ', prompt: 'p', cwd: CWD },
    { action: 'create', title: 't', prompt: 'p', cwd: CWD, mode: 'admin' },
    { action: 'create', title: 't', prompt: 'p', cwd: CWD, model: '' },
    { action: 'create', title: 't', prompt: 'p', cwd: CWD, itemId: '' },
    { action: 'unknown' },
    { action: 'send', workerId: first.worker.id, prompt: '' },
    { action: 'limit', limit: 0 },
    { action: 'limit', limit: -2 },
    { action: 'limit', limit: 1.5 },
    { action: 'limit', limit: '2' },
  ]) {
    rejects(() => store.command(BOT, bad), 'INVALID_INPUT')
  }
  rejects(() => store.command(BOT, null), 'INVALID_INPUT')
  rejects(() => create(store, BOT, { itemId: 'missing-item' }), 'NOT_FOUND')
  rejects(() => send(store, 'missing-worker', 'p'), 'NOT_FOUND')
  rejects(() => store.command(BOT, { action: 'pause', workerId: 'missing-worker' }), 'NOT_FOUND')
  rejects(() => store.command('', { action: 'limit', limit: 2 }), 'INVALID_INPUT')
  rejects(() => store.snapshot(''), 'INVALID_INPUT')
  rejects(() => store.bind(BOT, first.worker.id, ''), 'INVALID_INPUT')
  rejects(() => finish(store, first.run.id, 'done', 'x'), 'INVALID_INPUT')
  rejects(() => finish(store, first.run.id, 'completed', 42), 'INVALID_INPUT')
  rejects(() => finish(store, first.run.id, 'completed', 'ok'), 'CONFLICT') // still queued
  assert.deepEqual(store.snapshot(BOT), snapshot)
})

test('requestId makes create and send idempotent and rejects payload reuse with conflicts', t => {
  const { path } = tempFile(t)
  const store = openStore(t, path)

  const first = create(store, BOT, { requestId: 'req-create-1' })
  const replay = create(store, BOT, { requestId: 'req-create-1' })
  assert.deepEqual(replay, first)
  assert.equal(store.snapshot(BOT).items.length, 1)
  assert.equal(store.snapshot(BOT).workers.length, 1)
  assert.equal(store.snapshot(BOT).runs.length, 1)

  rejects(() => create(store, BOT, { requestId: 'req-create-1', title: 'Different' }), 'CONFLICT')
  rejects(() => create(store, BOT, { requestId: 'req-create-1', itemId: first.item.id }), 'CONFLICT')
  assert.equal(store.snapshot(BOT).workers.length, 1)

  // Same requestId in another action or another bot is independent.
  const attached = create(store, BOT, { requestId: 'req-create-2', itemId: first.item.id, title: 'Helper' })
  assert.equal(attached.item.id, first.item.id)
  const otherBot = create(store, OTHER, { requestId: 'req-create-1', title: 'Other bot' })
  assert.notEqual(otherBot.worker.id, first.worker.id)

  const queued = send(store, first.worker.id, 'second prompt', { requestId: 'req-send-1' })
  const queuedReplay = send(store, first.worker.id, 'second prompt', { requestId: 'req-send-1' })
  assert.deepEqual(queuedReplay, queued)
  assert.equal(store.snapshot(BOT).runs.length, 3)
  rejects(() => send(store, first.worker.id, 'other prompt', { requestId: 'req-send-1' }), 'CONFLICT')
  rejects(() => send(store, attached.worker.id, 'second prompt', { requestId: 'req-send-1' }), 'CONFLICT')
  assert.equal(store.snapshot(BOT).runs.length, 3)

  // Idempotency rows persist only digests of create and send payloads.
  const raw = new DatabaseSync(path)
  const idempotencyRows = raw.prepare('SELECT * FROM worker_idempotency ORDER BY rowid ASC').all()
  raw.close()
  assert.equal(idempotencyRows.length, 4)
  assert.equal(idempotencyRows.filter(row => row.action === 'send').length, 1)
  for (const row of idempotencyRows) {
    assert.match(row.signature, /^[0-9a-f]{64}$/)
    assert.equal(JSON.stringify(row).includes('second prompt'), false)
    assert.equal(JSON.stringify(row).includes('Run the suite'), false)
    assert.equal(JSON.stringify(row).includes('Fix the build'), false)
  }

  // A replayed create never reopens or reactivates anything; it returns the current records.
  const snapshotBefore = store.snapshot(BOT)
  assert.deepEqual(create(store, BOT, { requestId: 'req-create-1' }), {
    worker: snapshotBefore.workers[0],
    item: snapshotBefore.items[0],
    run: snapshotBefore.runs[0],
  })
  assert.deepEqual(store.snapshot(BOT), snapshotBefore)
})

test('claim is FIFO, single-running per worker and bounded by the per-bot limit', t => {
  const { path } = tempFile(t)
  const store = openStore(t, path)
  const a = create(store, BOT, { title: 'A' })
  const b = create(store, BOT, { title: 'B' })
  const a2 = send(store, a.worker.id, 'A second')
  const b2 = send(store, b.worker.id, 'B second')

  const claimed1 = store.claim(BOT)
  assert.equal(claimed1.run.id, a.run.id)
  assert.equal(claimed1.worker.status, 'running')
  assert.equal(claimed1.item.status, 'active')
  assert.equal(claimed1.run.status, 'running')
  assert.deepEqual(store.claim(OTHER), null)

  const claimed2 = store.claim(BOT)
  assert.equal(claimed2.run.id, b.run.id)
  // A already has a running run, so its next queued prompt is not picked even
  // though B has now been claimed too.
  assert.equal(store.claim(BOT), null)
  let snapshot = store.snapshot(BOT)
  assert.deepEqual(snapshot.runs.map(run => run.status), ['running', 'running', 'queued', 'queued'])
  assert.deepEqual(snapshot.workers.map(worker => worker.status), ['running', 'running'])
  assert.equal(snapshot.items[0].status, 'active')
  assert.equal(snapshot.items[1].status, 'active')

  const done = finish(store, a.run.id, 'completed', 'A first done')
  assert.equal(done.run.status, 'completed')
  assert.equal(done.run.result, 'A first done')
  assert.equal(done.worker.status, 'queued') // a2 is waiting, not auto-started
  assert.equal(done.item.status, 'open') // A still has queued work, nothing running

  const claimed3 = store.claim(BOT)
  assert.equal(claimed3.run.id, a2.run.id)
  assert.equal(claimed3.run.prompt, 'A second')
  assert.equal(claimed3.worker.status, 'running')
  assert.equal(store.claim(BOT), null)

  const bDone = finish(store, b.run.id, 'failed', 'B first failed')
  assert.equal(bDone.run.status, 'failed')
  assert.equal(bDone.worker.status, 'queued')
  const claimed4 = store.claim(BOT)
  assert.equal(claimed4.run.id, b2.run.id)

  finish(store, a2.run.id, 'completed', 'A second done')
  finish(store, b2.run.id, 'completed', 'B second done')
  snapshot = store.snapshot(BOT)
  assert.deepEqual(snapshot.workers.map(worker => worker.status), ['idle', 'idle'])
  assert.deepEqual(snapshot.items.map(item => item.status), ['done', 'done'])
  assert.equal(store.claim(BOT), null)
})

test('limit is per bot, defaults to 3 and gates claim until a slot is released', t => {
  const { path } = tempFile(t)
  const store = openStore(t, path)
  const workers = [create(store, BOT, { title: '1' }), create(store, BOT, { title: '2' }), create(store, BOT, { title: '3' }), create(store, BOT, { title: '4' })]
  for (let index = 0; index < 3; index += 1) create(store, OTHER, { title: `other-${index}` })

  for (const worker of workers.slice(0, 3)) assert.equal(store.claim(BOT).worker.id, worker.worker.id)
  assert.equal(store.claim(BOT), null)
  // The other bot's budget is independent.
  assert.ok(store.claim(OTHER))
  assert.ok(store.claim(OTHER))
  assert.ok(store.claim(OTHER))
  assert.equal(store.claim(OTHER), null)
  assert.equal(store.snapshot(OTHER).limit, 3)

  const limited = store.command(BOT, { action: 'limit', limit: 1 })
  assert.deepEqual(limited, { worker: null, item: null, run: null, limit: 1 })
  assert.equal(store.snapshot(BOT).limit, 1)
  assert.equal(store.snapshot(OTHER).limit, 3)
  // Three runs already running exceed the lowered cap; no new claims can pass it.
  assert.equal(store.claim(BOT), null)
  finish(store, workers[0].run.id, 'completed', 'x')
  assert.equal(store.claim(BOT), null)
  finish(store, workers[1].run.id, 'completed', 'x')
  assert.equal(store.claim(BOT), null)
  finish(store, workers[2].run.id, 'completed', 'x')
  const claimed4 = store.claim(BOT)
  assert.equal(claimed4.worker.id, workers[3].worker.id)
  assert.equal(store.claim(BOT), null)

  const reset = store.command(BOT, { action: 'limit' })
  assert.deepEqual(reset, { worker: null, item: null, run: null, limit: 3 })
  assert.equal(store.snapshot(BOT).limit, 3)
  assert.deepEqual(store.snapshot(OTHER).workers.map(worker => worker.status), ['running', 'running', 'running'])
  finish(store, claimed4.run.id, 'completed', 'last')
})

test('pause defers scheduling but lets a running run finish; resume derives the worker status', t => {
  const { path } = tempFile(t)
  const store = openStore(t, path)
  const a = create(store, BOT, { title: 'A' })
  const a2 = send(store, a.worker.id, 'A second')
  const b = create(store, BOT, { title: 'B' })

  const first = store.claim(BOT)
  assert.equal(first.run.id, a.run.id)
  const paused = store.command(BOT, { action: 'pause', workerId: a.worker.id })
  assert.equal(paused.worker.status, 'paused')
  assert.equal(paused.run.id, a.run.id)
  assert.equal(paused.run.status, 'running') // pause never kills or cancels the running run
  assert.equal(paused.item.status, 'active')
  rejects(() => store.command(BOT, { action: 'pause', workerId: a.worker.id }), 'CONFLICT')

  const bClaimed = store.claim(BOT)
  assert.equal(bClaimed.run.id, b.run.id)
  assert.equal(store.claim(BOT), null)
  let snapshot = store.snapshot(BOT)
  assert.deepEqual(snapshot.runs.map(run => run.status), ['running', 'queued', 'running'])
  assert.deepEqual(snapshot.workers.map(worker => worker.status), ['paused', 'running'])
  assert.deepEqual(snapshot.items.map(item => item.status), ['active', 'active'])

  const finished = finish(store, a.run.id, 'completed', 'finished while paused')
  assert.equal(finished.run.status, 'completed')
  assert.equal(finished.run.result, 'finished while paused')
  assert.equal(finished.worker.status, 'paused')
  assert.equal(finished.item.status, 'open')
  assert.equal(store.claim(BOT), null) // a2 waits on the paused worker

  const resumed = store.command(BOT, { action: 'resume', workerId: a.worker.id })
  assert.equal(resumed.worker.status, 'queued')
  assert.equal(resumed.run.id, a2.run.id)
  assert.equal(resumed.run.status, 'queued')
  assert.equal(resumed.item.status, 'open')
  rejects(() => store.command(BOT, { action: 'resume', workerId: a.worker.id }), 'CONFLICT')

  const claimedAgain = store.claim(BOT)
  assert.equal(claimedAgain.run.id, a2.run.id)
  assert.equal(claimedAgain.worker.status, 'running')
  assert.equal(store.claim(BOT), null)
  finish(store, a2.run.id, 'completed', 'A second done')
  finish(store, b.run.id, 'completed', 'B done')
  snapshot = store.snapshot(BOT)
  assert.deepEqual(snapshot.workers.map(worker => worker.status), ['idle', 'idle'])
  assert.deepEqual(snapshot.items.map(item => item.status), ['done', 'done'])

  // A queued-but-never-started worker can be paused before its first claim.
  const c = create(store, BOT, { title: 'C' })
  const c2 = send(store, c.worker.id, 'C second')
  const cPaused = store.command(BOT, { action: 'pause', workerId: c.worker.id })
  assert.equal(cPaused.worker.status, 'paused')
  assert.equal(cPaused.run.id, c2.run.id) // latest run while both stay queued
  assert.equal(cPaused.run.status, 'queued')
  assert.equal(store.claim(BOT), null)
  const cResumed = store.command(BOT, { action: 'resume', workerId: c.worker.id })
  assert.equal(cResumed.worker.status, 'queued')
  assert.equal(cResumed.item.status, 'open')
  assert.equal(store.claim(BOT).run.id, c.run.id)
  finish(store, c.run.id, 'completed', 'C first')
  assert.equal(store.claim(BOT).run.id, c2.run.id)
  finish(store, c2.run.id, 'completed', 'C second')
  assert.equal(store.claim(BOT), null)
})

test('stop cancels only queued runs, fences the running completion and blocks new work', t => {
  const { path } = tempFile(t)
  const store = openStore(t, path)
  const a = create(store, BOT, { title: 'A' })
  const a2 = send(store, a.worker.id, 'A second')

  // Queued worker: stop cancels its queued runs immediately.
  const stoppedA = store.command(BOT, { action: 'stop', workerId: a.worker.id })
  assert.equal(stoppedA.worker.status, 'stopped')
  assert.equal(stoppedA.run.id, a2.run.id)
  assert.equal(stoppedA.run.status, 'cancelled')
  assert.equal(stoppedA.run.result, null)
  assert.equal(stoppedA.item.status, 'done')
  rejects(() => store.command(BOT, { action: 'stop', workerId: a.worker.id }), 'CONFLICT')
  rejects(() => store.command(BOT, { action: 'resume', workerId: a.worker.id }), 'CONFLICT')
  rejects(() => store.command(BOT, { action: 'pause', workerId: a.worker.id }), 'CONFLICT')
  rejects(() => send(store, a.worker.id, 'more work'), 'CONFLICT')
  let snapshot = store.snapshot(BOT)
  assert.deepEqual(snapshot.runs.map(run => run.status), ['cancelled', 'cancelled'])
  assert.equal(store.claim(BOT), null)

  // Running worker: pause then stop leaves the running run alive for the caller
  // to abort, but its completion can only ever become cancelled.
  const b = create(store, BOT, { title: 'B' })
  const b2 = send(store, b.worker.id, 'B second')
  const claimed = store.claim(BOT)
  assert.equal(claimed.run.id, b.run.id)
  store.command(BOT, { action: 'pause', workerId: b.worker.id })
  const stoppedB = store.command(BOT, { action: 'stop', workerId: b.worker.id })
  assert.equal(stoppedB.worker.status, 'stopped')
  assert.equal(stoppedB.run.status, 'running')
  assert.equal(stoppedB.item.status, 'active')
  snapshot = store.snapshot(BOT)
  assert.deepEqual(snapshot.runs.filter(run => run.workerId === b.worker.id).map(run => run.status), ['running', 'cancelled'])
  assert.equal(store.claim(BOT), null)

  const fenced = finish(store, b.run.id, 'completed', 'must not escape')
  assert.equal(fenced.run.status, 'cancelled')
  assert.equal(fenced.run.result, null)
  assert.equal(fenced.worker.status, 'stopped')
  assert.equal(fenced.item.status, 'done')
  assert.deepEqual(store.pendingResults(BOT), [])
  rejects(() => finish(store, b.run.id, 'completed', 'again'), 'CONFLICT')
  rejects(() => finish(store, b2.run.id, 'completed', 'not running'), 'CONFLICT')
  rejects(() => store.markDelivered(BOT, b.run.id), 'CONFLICT')
  assert.equal(store.snapshot(BOT).runs.find(run => run.id === b.run.id).result, null)

  // Direct cancelled finish also clears any result and failed is fenced too.
  const c = create(store, BOT, { title: 'C' })
  assert.equal(store.claim(BOT).run.id, c.run.id)
  assert.equal(finish(store, c.run.id, 'cancelled', 'ignored').run.result, null)
  const d = create(store, BOT, { title: 'D' })
  assert.equal(store.claim(BOT).run.id, d.run.id)
  store.command(BOT, { action: 'stop', workerId: d.worker.id })
  const failedFence = finish(store, d.run.id, 'failed', 'also must not escape')
  assert.equal(failedFence.run.status, 'cancelled')
  assert.equal(failedFence.run.result, null)
  assert.deepEqual(store.pendingResults(BOT), [])
})

test('delete refuses running workers, removes idle workers with their runs, and close gates items', t => {
  const { path } = tempFile(t)
  const store = openStore(t, path)
  const a = create(store, BOT, { title: 'A' })
  const a2 = send(store, a.worker.id, 'A second')
  assert.equal(store.claim(BOT).run.id, a.run.id)
  rejects(() => store.command(BOT, { action: 'delete', workerId: a.worker.id }), 'CONFLICT')
  assert.equal(store.snapshot(BOT).workers.length, 1)

  const b = create(store, BOT, { title: 'B' })
  const b2 = send(store, b.worker.id, 'B second')
  rejects(() => store.command(BOT, { action: 'close', itemId: b.item.id }), 'CONFLICT')
  const removedB = store.command(BOT, { action: 'delete', workerId: b.worker.id })
  assert.equal(removedB.worker.id, b.worker.id)
  assert.equal(removedB.worker.status, 'deleted')
  assert.equal(removedB.run.id, b2.run.id)
  assert.equal(removedB.item.id, b.item.id)
  assert.equal(removedB.item.status, 'done')
  rejects(() => store.command(BOT, { action: 'delete', workerId: b.worker.id }), 'NOT_FOUND')
  rejects(() => send(store, b.worker.id, 'no'), 'NOT_FOUND')
  rejects(() => finish(store, b.run.id, 'completed', 'no'), 'NOT_FOUND')
  rejects(() => store.bind(BOT, b.worker.id, 'session-deleted'), 'NOT_FOUND')
  let snapshot = store.snapshot(BOT)
  assert.deepEqual(snapshot.workers.map(worker => worker.id), [a.worker.id])
  assert.deepEqual(snapshot.runs.map(run => run.id), [a.run.id, a2.run.id])
  assert.deepEqual(snapshot.items.map(item => [item.id, item.status]), [[a.item.id, 'active'], [b.item.id, 'done']])
  assert.equal(store.claim(BOT), null) // A is already running; a2 is serial-blocked

  rejects(() => store.command(BOT, { action: 'close', itemId: a.item.id }), 'CONFLICT')
  finish(store, a.run.id, 'completed', 'A first')
  rejects(() => store.command(BOT, { action: 'close', itemId: a.item.id }), 'CONFLICT')
  assert.equal(store.claim(BOT).run.id, a2.run.id)
  rejects(() => store.command(BOT, { action: 'close', itemId: a.item.id }), 'CONFLICT')
  finish(store, a2.run.id, 'completed', 'A second')
  const closed = store.command(BOT, { action: 'close', itemId: b.item.id })
  assert.deepEqual(closed, { worker: null, item: { ...b.item, status: 'closed', updatedAt: closed.item.updatedAt }, run: null })
  rejects(() => store.command(BOT, { action: 'close', itemId: b.item.id }), 'CONFLICT')
  rejects(() => store.command(BOT, { action: 'close', itemId: 'missing' }), 'NOT_FOUND')
  rejects(() => store.command(OTHER, { action: 'close', itemId: a.item.id }), 'NOT_FOUND')
  rejects(() => create(store, BOT, { itemId: b.item.id }), 'CONFLICT')
  rejects(() => store.command(BOT, { action: 'close', itemId: b.item.id }), 'CONFLICT')

  const closedA = store.command(BOT, { action: 'close', itemId: a.item.id })
  assert.equal(closedA.item.status, 'closed')
  rejects(() => send(store, a.worker.id, 'late work'), 'CONFLICT')
  rejects(() => store.command(BOT, { action: 'pause', workerId: a.worker.id }), 'CONFLICT')
  rejects(() => store.command(BOT, { action: 'resume', workerId: a.worker.id }), 'CONFLICT')
  rejects(() => store.command(BOT, { action: 'stop', workerId: a.worker.id }), 'CONFLICT')
  rejects(() => create(store, BOT, { itemId: a.item.id }), 'CONFLICT')
  rejects(() => store.command(BOT, { action: 'pause', workerId: 'missing-worker' }), 'NOT_FOUND')

  // A worker on a closed item can still be cleaned up, and tombstones vanish
  // from snapshots while the closed item remains.
  const removedA = store.command(BOT, { action: 'delete', workerId: a.worker.id })
  assert.equal(removedA.worker.status, 'deleted')
  assert.equal(removedA.item.status, 'closed')
  snapshot = store.snapshot(BOT)
  assert.deepEqual(snapshot.workers, [])
  assert.deepEqual(snapshot.runs, [])
  assert.deepEqual(snapshot.items.map(item => [item.id, item.status]), [[a.item.id, 'closed'], [b.item.id, 'closed']])
  assert.equal(store.claim(BOT), null)

  // Paused queued work still counts as unfinished for close.
  const c = create(store, BOT, { title: 'C' })
  store.command(BOT, { action: 'pause', workerId: c.worker.id })
  rejects(() => store.command(BOT, { action: 'close', itemId: c.item.id }), 'CONFLICT')
  store.command(BOT, { action: 'delete', workerId: c.worker.id })
  assert.equal(store.command(BOT, { action: 'close', itemId: c.item.id }).item.status, 'closed')
})

test('bind reserves a session id exclusively and workerOf resolves live and tombstoned workers', t => {
  const { path } = tempFile(t)
  const store = openStore(t, path)
  const a = create(store, BOT, { title: 'A' })
  const b = create(store, BOT, { title: 'B' })
  assert.equal(store.workerOf('session-a'), null)
  assert.equal(store.workerOf(''), null)
  assert.equal(store.workerOf(null), null)

  const bound = store.bind(BOT, a.worker.id, 'session-a')
  assert.equal(bound.worker.sessionId, 'session-a')
  assert.equal(bound.worker.id, a.worker.id)
  assert.equal(bound.item.id, a.item.id)
  assert.equal(bound.run.id, a.run.id)
  assert.equal(store.snapshot(BOT).workers.find(worker => worker.id === a.worker.id).sessionId, 'session-a')
  assert.deepEqual(store.bind(BOT, a.worker.id, 'session-a'), bound) // same binding is a no-op
  assert.equal(store.workerOf('session-a').id, a.worker.id)
  assert.equal(store.workerOf('session-unknown'), null)

  rejects(() => store.bind(BOT, b.worker.id, 'session-a'), 'CONFLICT')
  rejects(() => store.bind(OTHER, a.worker.id, 'session-other'), 'NOT_FOUND')
  rejects(() => store.bind(BOT, 'missing-worker', 'session-x'), 'NOT_FOUND')
  rejects(() => store.bind(BOT, a.worker.id, '   '), 'INVALID_INPUT')
  assert.equal(store.workerOf('session-other'), null)
  assert.equal(store.bind(BOT, b.worker.id, 'session-b').worker.sessionId, 'session-b')
  assert.equal(store.workerOf('session-b').id, b.worker.id)

  // Tombstoned workers stay guard-visible but their session id remains reserved.
  store.command(BOT, { action: 'delete', workerId: b.worker.id })
  assert.equal(store.workerOf('session-b').status, 'deleted')
  assert.equal(store.workerOf('session-b').id, b.worker.id)
  const c = create(store, BOT, { title: 'C' })
  rejects(() => store.bind(BOT, c.worker.id, 'session-b'), 'CONFLICT')
  rejects(() => store.bind(BOT, a.worker.id, 'session-b'), 'CONFLICT')
  assert.equal(store.snapshot(BOT).workers.every(worker => worker.id !== b.worker.id), true)
})

test('recover interrupts running work without replaying it and survives a reopen', t => {
  const { path } = tempFile(t)
  let store = createWorkerStore(path)
  const a = create(store, BOT, { title: 'A' })
  const a2 = send(store, a.worker.id, 'A second')
  const b = create(store, BOT, { title: 'B' })
  const c = create(store, BOT, { title: 'C' })
  assert.equal(store.claim(BOT).run.id, a.run.id)
  store.command(BOT, { action: 'pause', workerId: b.worker.id })
  store.command(BOT, { action: 'stop', workerId: c.worker.id })
  const beforeCrash = store.snapshot(BOT)
  store.close()
  assert.equal(typeof store.close(), 'undefined') // idempotent

  store = openStore(t, path)
  assert.deepEqual(store.snapshot(BOT), beforeCrash)
  const recovered = store.recover()
  assert.deepEqual(recovered.runs.map(run => [run.id, run.status]), [[a.run.id, 'interrupted']])
  assert.deepEqual(recovered.workers.map(worker => [worker.id, worker.status]), [[a.worker.id, 'queued']])
  assert.deepEqual(recovered.items.map(item => [item.id, item.status]), [[a.item.id, 'open']])
  const afterRecover = store.snapshot(BOT)
  assert.deepEqual(afterRecover.workers.map(worker => worker.status), ['queued', 'paused', 'stopped'])
  assert.deepEqual(afterRecover.items.map(item => item.status), ['open', 'open', 'done'])
  assert.equal(afterRecover.runs.find(run => run.id === a.run.id).status, 'interrupted')
  assert.equal(afterRecover.runs.find(run => run.id === c.run.id).status, 'cancelled')

  // The interrupted prompt itself is never claimed again; only the original
  // queued follow-up is picked up.
  const resumedWork = store.claim(BOT)
  assert.equal(resumedWork.run.id, a2.run.id)
  assert.notEqual(resumedWork.run.id, a.run.id)
  finish(store, a2.run.id, 'completed', 'A second after restart')
  assert.equal(store.claim(BOT), null) // B is still paused, C still stopped
  rejects(() => finish(store, a.run.id, 'completed', 'replayed'), 'CONFLICT')
  // Only the completed follow-up is deliverable; the interrupted run is not.
  assert.deepEqual(store.pendingResults(BOT).map(entry => entry.run.id), [a2.run.id])
  rejects(() => store.markDelivered(BOT, a.run.id), 'CONFLICT')
  store.markDelivered(BOT, a2.run.id)
  assert.deepEqual(store.pendingResults(BOT), [])
  assert.deepEqual(store.recover(), { items: [], workers: [], runs: [] })

  // Paused queued work is preserved across recovery and can be resumed.
  const bResumed = store.command(BOT, { action: 'resume', workerId: b.worker.id })
  assert.equal(bResumed.worker.status, 'queued')
  const claimedB = store.claim(BOT)
  assert.equal(claimedB.run.id, b.run.id)
  finish(store, b.run.id, 'completed', 'B recovered')
  assert.equal(store.claim(BOT), null)
  assert.deepEqual(store.snapshot(BOT).workers.map(worker => [worker.id, worker.status]), [[a.worker.id, 'idle'], [b.worker.id, 'idle'], [c.worker.id, 'stopped']])

  store.close()
  for (const operation of [
    () => store.snapshot(BOT),
    () => store.workers(BOT),
    () => store.replayCreate(BOT, { title: 't', prompt: 'p', cwd: CWD, requestId: 'after-close' }),
    () => store.command(BOT, { action: 'limit', limit: 2 }),
    () => store.claim(BOT),
    () => store.bind(BOT, a.worker.id, 'session-closed'),
    () => store.finish(BOT, a.run.id, 'completed', 'late'),
    () => store.recover(),
    () => store.workerOf('session-a'),
    () => store.pendingResults(BOT),
    () => store.markDelivered(BOT, a.run.id),
  ]) {
    rejects(operation, 'STORE_CLOSED')
  }
  assert.equal(typeof store.close(), 'undefined')
})

test('pendingResults exposes only undelivered completed or failed results and markDelivered is idempotent', t => {
  const { path } = tempFile(t)
  const store = openStore(t, path)
  const a = create(store, BOT, { title: 'A' })
  const b = create(store, BOT, { title: 'B' })
  assert.equal(store.claim(BOT).run.id, a.run.id)
  assert.equal(store.claim(BOT).run.id, b.run.id)
  finish(store, a.run.id, 'completed', 'A ok')
  finish(store, b.run.id, 'failed', 'B failed')
  assert.deepEqual(store.pendingResults(BOT).map(entry => [entry.worker.id, entry.run.id, entry.run.status, entry.run.result]), [
    [a.worker.id, a.run.id, 'completed', 'A ok'],
    [b.worker.id, b.run.id, 'failed', 'B failed'],
  ])
  assert.deepEqual(store.pendingResults(OTHER), [])
  rejects(() => store.markDelivered(OTHER, a.run.id), 'NOT_FOUND')
  assert.equal(store.pendingResults(BOT).length, 2)

  const deliveredA = store.markDelivered(BOT, a.run.id)
  assert.equal(deliveredA.run.id, a.run.id)
  assert.equal(deliveredA.run.status, 'completed')
  assert.equal(deliveredA.run.result, 'A ok')
  assert.equal(deliveredA.worker.id, a.worker.id)
  assert.deepEqual(store.pendingResults(BOT).map(entry => entry.run.id), [b.run.id])
  const deliveredAgain = store.markDelivered(BOT, a.run.id)
  assert.deepEqual(deliveredAgain, deliveredA)
  assert.deepEqual(store.pendingResults(BOT).map(entry => entry.run.id), [b.run.id])
  assert.equal(store.markDelivered(BOT, b.run.id).run.status, 'failed')
  assert.deepEqual(store.pendingResults(BOT), [])

  // Cancelled and interrupted runs never enter the outbox.
  const c = create(store, BOT, { title: 'C' })
  assert.equal(store.claim(BOT).run.id, c.run.id)
  finish(store, c.run.id, 'cancelled', 'ignored')
  assert.deepEqual(store.pendingResults(BOT), [])
  rejects(() => store.markDelivered(BOT, c.run.id), 'CONFLICT')
  const d = create(store, BOT, { title: 'D' })
  assert.equal(store.claim(BOT).run.id, d.run.id)
  store.recover()
  assert.deepEqual(store.pendingResults(BOT), [])
  rejects(() => store.markDelivered(BOT, d.run.id), 'CONFLICT')

  // Undelivered queued or running runs cannot be marked delivered.
  const e = create(store, BOT, { title: 'E' })
  rejects(() => store.markDelivered(BOT, e.run.id), 'CONFLICT')
  assert.equal(store.claim(BOT).run.id, e.run.id)
  rejects(() => store.markDelivered(BOT, e.run.id), 'CONFLICT')
  finish(store, e.run.id, 'completed', 'E ok')
  assert.deepEqual(store.pendingResults(BOT).map(entry => entry.run.id), [e.run.id])
  assert.equal(store.markDelivered(BOT, e.run.id).run.result, 'E ok')
  assert.deepEqual(store.pendingResults(BOT), [])
  rejects(() => store.markDelivered(BOT, 'missing-run'), 'NOT_FOUND')
  rejects(() => store.markDelivered('', e.run.id), 'INVALID_INPUT')
  rejects(() => store.pendingResults(''), 'INVALID_INPUT')
})

test('workers hot-path read returns live rows only; replayCreate peeks before worktree creation', t => {
  const { path } = tempFile(t)
  const store = openStore(t, path)
  assert.deepEqual(store.workers(BOT), [])
  assert.equal(store.replayCreate(BOT, { requestId: 'unseen', title: 'New', prompt: 'hello', cwd: CWD }), null)
  assert.deepEqual(store.workers(BOT), [])
  assert.equal(store.replayCreate(BOT, { title: 'No request id' }), null)
  rejects(() => store.replayCreate(BOT, null), 'INVALID_INPUT')
  rejects(() => store.workers(''), 'INVALID_INPUT')

  const generated = create(store, BOT, {
    title: 'Isolated task',
    prompt: 'secret prompt material',
    cwd: '/tmp/generated-worktree-1',
    requestedCwd: 'packages/app',
    isolate: true,
    model: 'deepseek-chat',
    requestId: 'req-isolated',
  })
  const deleted = create(store, BOT, { title: 'Disposable' })
  store.command(BOT, { action: 'delete', workerId: deleted.worker.id })
  const all = store.snapshot(BOT)
  assert.deepEqual(store.workers(BOT), all.workers)
  assert.deepEqual(store.workers(BOT).map(worker => worker.id), [generated.worker.id])
  assert.deepEqual(store.workers(OTHER), [])

  // Replay is matched on raw requestedCwd + isolate, so a fresh generated
  // worktree path still resolves to the original records.
  const replay = store.replayCreate(BOT, {
    title: 'Isolated task',
    prompt: 'secret prompt material',
    cwd: '/tmp/generated-worktree-2',
    requestedCwd: 'packages/app',
    isolate: true,
    model: 'deepseek-chat',
    requestId: 'req-isolated',
  })
  assert.deepEqual(replay, { worker: all.workers[0], item: all.items[0], run: all.runs[0] })
  assert.deepEqual(store.snapshot(BOT), all) // peek never mutates
  assert.equal(store.replayCreate(OTHER, { title: 'Isolated task', prompt: 'secret prompt material', cwd: '/tmp/generated-worktree-9', requestedCwd: 'packages/app', isolate: true, model: 'deepseek-chat', requestId: 'req-isolated' }), null)

  // Any payload difference under the same requestId is a conflict, and nothing is created.
  const variant = { title: 'Isolated task', prompt: 'secret prompt material', requestedCwd: 'packages/app', isolate: true, model: 'deepseek-chat', requestId: 'req-isolated' }
  for (const changed of [
    { ...variant, title: 'Another title' },
    { ...variant, prompt: 'another prompt' },
    { ...variant, requestedCwd: 'packages/other' },
    { ...variant, isolate: false },
    { ...variant, model: 'other-model' },
    { ...variant, mode: 'write' },
    { ...variant, itemId: generated.item.id },
  ]) {
    rejects(() => store.replayCreate(BOT, changed), 'CONFLICT')
    rejects(() => store.command(BOT, { action: 'create', ...changed, cwd: '/tmp/generated-worktree-3' }), 'CONFLICT')
  }
  assert.deepEqual(store.snapshot(BOT), all)

  // With no raw requested cwd, the resolved cwd participates in the signature.
  const plain = create(store, BOT, { title: 'Plain', prompt: 'plain prompt', cwd: '/plain/one', requestId: 'req-plain' })
  assert.deepEqual(store.replayCreate(BOT, { title: 'Plain', prompt: 'plain prompt', cwd: '/plain/one', requestId: 'req-plain' }), {
    worker: plain.worker,
    item: plain.item,
    run: plain.run,
  })
  rejects(() => store.replayCreate(BOT, { title: 'Plain', prompt: 'plain prompt', cwd: '/plain/two', requestId: 'req-plain' }), 'CONFLICT')

  // The idempotency table only holds a SHA-256 digest, never the raw prompt.
  const raw = new DatabaseSync(path)
  const rows = raw.prepare('SELECT * FROM worker_idempotency ORDER BY rowid ASC').all()
  raw.close()
  assert.equal(rows.length, 2)
  for (const row of rows) {
    assert.match(row.signature, /^[0-9a-f]{64}$/)
    assert.equal(JSON.stringify(row).includes('secret prompt material'), false)
    assert.equal(JSON.stringify(row).includes('plain prompt'), false)
    assert.equal(JSON.stringify(row).includes('Isolated task'), false)
  }
})
