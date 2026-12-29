// Private worker persistence: one SQLite file holding work items, their workers
// and each worker's serial run queue. Every method is synchronous so callers can
// use it inside a single owner turn without awaiting; multi-step transitions run
// in BEGIN IMMEDIATE transactions and roll back completely on any validation or
// state error.
import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export const DEFAULT_CONCURRENCY_LIMIT = 3

const FINISH_STATUSES = new Set(['completed', 'failed', 'cancelled'])
const OUTBOX_STATUSES = new Set(['completed', 'failed'])
const MODES = new Set(['read', 'write'])
const ACTIONS = new Set(['create', 'send', 'pause', 'resume', 'stop', 'delete', 'close', 'limit'])
const SCHEMA_VERSION = 1

export class WorkerStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'WorkerStoreError'
    this.code = code
  }
}

const invalid = message => new WorkerStoreError('INVALID_INPUT', message)
const notFound = message => new WorkerStoreError('NOT_FOUND', message)
const conflict = message => new WorkerStoreError('CONFLICT', message)

function nonEmpty(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw invalid(`${name} must be a non-empty string`)
  return value
}

function optionalText(value, name) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.trim() === '') throw invalid(`${name} must be a non-empty string when provided`)
  return value
}

function optionalRequestId(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.trim() === '') throw invalid('requestId must be a non-empty string when provided')
  return value
}

// Validate the fields that identify a create request. The returned parts are
// also the exact material hashed into the idempotency signature; neither the
// prompt text nor any other raw payload is persisted in that table.
function createIntent(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw invalid('command input must be an object')
  const title = nonEmpty(input.title, 'title')
  const prompt = nonEmpty(input.prompt, 'prompt')
  const mode = input.mode === undefined ? 'read' : input.mode
  if (!MODES.has(mode)) throw invalid('mode must be read or write')
  const model = optionalText(input.model, 'model')
  const itemId = input.itemId === undefined || input.itemId === null ? null : nonEmpty(input.itemId, 'itemId')
  if (input.isolate !== undefined && typeof input.isolate !== 'boolean') throw invalid('isolate must be a boolean')
  const isolate = input.isolate === true
  const requestedCwd = input.requestedCwd === undefined || input.requestedCwd === null ? '' : input.requestedCwd
  if (typeof requestedCwd !== 'string') throw invalid('requestedCwd must be a string')
  // A generated worktree path differs on every attempt, so when the caller's
  // raw requested cwd is present it (with isolate) stands in for `cwd`.
  const location = requestedCwd !== '' ? requestedCwd : nonEmpty(input.cwd, 'cwd')
  const originWorkId = optionalText(input.originWorkId, 'originWorkId')
  return { title, prompt, mode, model, itemId, isolate, location, originWorkId, requestId: optionalRequestId(input.requestId) }
}

function digestPayload(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

function createSignature(intent) {
  return digestPayload({
    v: 3,
    title: intent.title,
    prompt: intent.prompt,
    mode: intent.mode,
    model: intent.model,
    itemId: intent.itemId,
    isolate: intent.isolate,
    location: intent.location,
    originWorkId: intent.originWorkId,
  })
}

function timestamp(row) {
  return Number(row)
}

function itemRow(row) {
  return {
    id: row.id,
    botId: row.bot_id,
    status: row.status,
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
    title: row.title,
  }
}

function workerRow(row) {
  return {
    id: row.id,
    botId: row.bot_id,
    status: row.status,
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
    itemId: row.item_id,
    title: row.title,
    sessionId: row.session_id ?? null,
    cwd: row.cwd,
    mode: row.mode,
    model: row.model ?? null,
  }
}

function runRow(row) {
  return {
    id: row.id,
    botId: row.bot_id,
    status: row.status,
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
    workerId: row.worker_id,
    prompt: row.prompt,
    result: row.result ?? null,
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS items (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  bot_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_worker_items_bot ON items(bot_id, seq);

CREATE TABLE IF NOT EXISTS workers (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  bot_id TEXT NOT NULL,
  item_id TEXT NOT NULL REFERENCES items(id),
  title TEXT NOT NULL,
  session_id TEXT,
  cwd TEXT NOT NULL,
  mode TEXT NOT NULL,
  model TEXT,
  status TEXT NOT NULL,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_worker_workers_bot ON workers(bot_id, seq);
CREATE INDEX IF NOT EXISTS idx_worker_workers_item ON workers(item_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_worker_workers_session ON workers(session_id) WHERE session_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS runs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  bot_id TEXT NOT NULL,
  worker_id TEXT NOT NULL REFERENCES workers(id),
  prompt TEXT NOT NULL,
  result TEXT,
  status TEXT NOT NULL,
  origin_work_id TEXT,
  wait_ready INTEGER NOT NULL DEFAULT 1,
  delivered_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_worker_runs_bot_status ON runs(bot_id, status, seq);
CREATE INDEX IF NOT EXISTS idx_worker_runs_worker_status ON runs(worker_id, status, seq);
CREATE INDEX IF NOT EXISTS idx_worker_runs_outbox ON runs(bot_id, status, delivered_at, seq);

CREATE TABLE IF NOT EXISTS worker_limits (
  bot_id TEXT PRIMARY KEY,
  max_running INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS worker_idempotency (
  bot_id TEXT NOT NULL,
  action TEXT NOT NULL,
  request_id TEXT NOT NULL,
  signature TEXT NOT NULL,
  worker_id TEXT,
  item_id TEXT,
  run_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, action, request_id)
);
`

// Usage also needs completed Workers. Read only the durable bindings, without
// starting the scheduler, recovering runs or exposing private prompts and results.
export function workerSessionOwners(path) {
  if (!existsSync(path)) return []
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db.prepare("SELECT session_id AS sessionId, bot_id AS botId FROM workers WHERE session_id GLOB 'session-dk-worker-*'").all()
  } finally {
    db.close()
  }
}

export function createWorkerStore(path) {
  if (typeof path !== 'string' || path.trim() === '') throw invalid('store path must be a non-empty string')
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })

  let db
  let closed = false
  try {
    db = new DatabaseSync(path)
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
    if (version > SCHEMA_VERSION) throw new Error(`worker store schema version ${version} is newer than supported ${SCHEMA_VERSION}`)
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('PRAGMA foreign_keys = ON')
    try { db.exec('PRAGMA journal_mode = WAL') } catch { /* in-memory databases stay in memory mode */ }
    db.exec('PRAGMA synchronous = FULL')
    db.exec(SCHEMA)
    const runsColumns = new Set(db.prepare('PRAGMA table_info(runs)').all().map(col => col.name))
    if (!runsColumns.has('origin_work_id')) db.exec('ALTER TABLE runs ADD COLUMN origin_work_id TEXT')
    if (!runsColumns.has('wait_ready')) db.exec('ALTER TABLE runs ADD COLUMN wait_ready INTEGER NOT NULL DEFAULT 1')
    if (version === 0) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
  } catch (error) {
    try { db?.close() } catch { /* ignore cleanup failure */ }
    throw error
  }

  const ensureOpen = () => {
    if (closed) throw new WorkerStoreError('STORE_CLOSED', 'worker store is closed')
  }
  const all = (sql, ...params) => db.prepare(sql).all(...params)
  const get = (sql, ...params) => db.prepare(sql).get(...params)
  const run = (sql, ...params) => db.prepare(sql).run(...params)

  function transact(fn) {
    ensureOpen()
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* preserve the original failure */ }
      throw error
    }
  }

  function readItem(id, botId) {
    return get('SELECT * FROM items WHERE id = ? AND bot_id = ?', id, botId) ?? null
  }

  function readLiveWorker(id, botId) {
    return get('SELECT * FROM workers WHERE id = ? AND bot_id = ? AND deleted_at IS NULL', id, botId) ?? null
  }

  function readWorker(id) {
    return get('SELECT * FROM workers WHERE id = ?', id) ?? null
  }

  function readRun(id) {
    return get('SELECT * FROM runs WHERE id = ?', id) ?? null
  }

  function readLimit(botId) {
    const row = get('SELECT max_running FROM worker_limits WHERE bot_id = ?', botId)
    return row ? Number(row.max_running) : DEFAULT_CONCURRENCY_LIMIT
  }

  function hasRun(workerId, status) {
    return Boolean(get('SELECT 1 AS present FROM runs WHERE worker_id = ? AND status = ? LIMIT 1', workerId, status))
  }

  function deriveWorkerStatus(workerId) {
    if (hasRun(workerId, 'running')) return 'running'
    if (hasRun(workerId, 'queued')) return 'queued'
    return 'idle'
  }

  function desiredItemStatus(itemId) {
    const running = get(
      `SELECT 1 AS present FROM runs r JOIN workers w ON w.id = r.worker_id
       WHERE w.item_id = ? AND w.deleted_at IS NULL AND r.status = 'running' LIMIT 1`,
      itemId,
    )
    if (running) return 'active'
    const queued = get(
      `SELECT 1 AS present FROM runs r JOIN workers w ON w.id = r.worker_id
       WHERE w.item_id = ? AND w.deleted_at IS NULL AND r.status = 'queued' LIMIT 1`,
      itemId,
    )
    if (queued) return 'open'
    return 'done'
  }

  function refreshItem(itemId, now) {
    const item = get('SELECT * FROM items WHERE id = ?', itemId)
    if (!item) return null
    if (item.status === 'closed') return item
    const next = desiredItemStatus(itemId)
    run('UPDATE items SET status = ?, updated_at = ? WHERE id = ?', next, now, itemId)
    return get('SELECT * FROM items WHERE id = ?', itemId)
  }

  function refreshWorker(workerId, now) {
    const worker = readWorker(workerId)
    if (!worker || worker.deleted_at != null) return worker
    if (worker.status === 'paused' || worker.status === 'stopped') return worker
    const next = deriveWorkerStatus(workerId)
    if (next !== worker.status) run('UPDATE workers SET status = ?, updated_at = ? WHERE id = ?', next, now, workerId)
    return readWorker(workerId)
  }

  function focusRun(workerId) {
    const running = get("SELECT * FROM runs WHERE worker_id = ? AND status = 'running' ORDER BY seq DESC LIMIT 1", workerId)
    if (running) return running
    return get('SELECT * FROM runs WHERE worker_id = ? ORDER BY seq DESC LIMIT 1', workerId) ?? null
  }

  function latestRun(workerId) {
    return get('SELECT * FROM runs WHERE worker_id = ? ORDER BY seq DESC LIMIT 1', workerId) ?? null
  }

  function replayIdempotent(row) {
    const worker = row.worker_id ? readWorker(row.worker_id) : null
    const item = row.item_id ? get('SELECT * FROM items WHERE id = ?', row.item_id) : null
    const storedRun = row.run_id ? readRun(row.run_id) : null
    return {
      worker: worker ? workerRow(worker) : null,
      item: item ? itemRow(item) : null,
      run: storedRun ? runRow(storedRun) : null,
    }
  }

  function rememberRequest(botId, action, requestId, signature, workerId, itemId, runId, now) {
    run(
      `INSERT INTO worker_idempotency
       (bot_id, action, request_id, signature, worker_id, item_id, run_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      botId, action, requestId, signature, workerId, itemId, runId, now,
    )
  }

  function snapshot(botId) {
    ensureOpen()
    nonEmpty(botId, 'botId')
    const items = all('SELECT * FROM items WHERE bot_id = ? ORDER BY seq ASC', botId).map(itemRow)
    const workers = listWorkers(botId)
    const runs = all(
      `SELECT r.* FROM runs r JOIN workers w ON w.id = r.worker_id
       WHERE r.bot_id = ? AND w.deleted_at IS NULL ORDER BY r.seq ASC`,
      botId,
    ).map(runRow)
    return { items, workers, runs, limit: readLimit(botId) }
  }

  function listWorkers(botId) {
    return all('SELECT * FROM workers WHERE bot_id = ? AND deleted_at IS NULL ORDER BY seq ASC', botId).map(workerRow)
  }

  // Hot-path read for schedulers/guards: only the live worker rows, no runs or
  // items, and never tombstones.
  function workers(botId) {
    ensureOpen()
    nonEmpty(botId, 'botId')
    return listWorkers(botId)
  }

  // Peek-only companion to create, callable before any worktree is created.
  // Returns the stored response for a matching requestId, null when unseen, and
  // throws on a requestId reused with a different payload.
  function replayCreate(botId, input) {
    ensureOpen()
    nonEmpty(botId, 'botId')
    if (input === null || typeof input !== 'object' || Array.isArray(input)) throw invalid('command input must be an object')
    if (!optionalRequestId(input.requestId)) return null
    const intent = createIntent(input)
    const previous = get(
      'SELECT * FROM worker_idempotency WHERE bot_id = ? AND action = ? AND request_id = ?',
      botId, 'create', intent.requestId,
    )
    if (!previous) return null
    if (previous.signature !== createSignature(intent)) throw conflict('requestId was already used with a different payload')
    return replayIdempotent(previous)
  }

  function workerOf(sessionId) {
    ensureOpen()
    if (typeof sessionId !== 'string' || sessionId === '') return null
    const row = get('SELECT * FROM workers WHERE session_id = ?', sessionId)
    return row ? workerRow(row) : null
  }

  function pendingResults(botId) {
    ensureOpen()
    nonEmpty(botId, 'botId')
    const rows = all(
      `SELECT r.id AS run_id, r.worker_id AS worker_id, r.origin_work_id AS origin_work_id
       FROM runs r JOIN workers w ON w.id = r.worker_id
       WHERE r.bot_id = ? AND w.deleted_at IS NULL
         AND r.delivered_at IS NULL
         AND (
           r.status IN ('completed', 'failed')
           OR (r.origin_work_id IS NOT NULL AND r.status IN ('cancelled', 'interrupted'))
         )
       ORDER BY r.updated_at ASC, r.seq ASC`,
      botId,
    )
    return rows.map(row => {
      const worker = readWorker(row.worker_id)
      const runRowData = readRun(row.run_id)
      return { worker: workerRow(worker), run: runRow(runRowData), originWorkId: row.origin_work_id ?? null }
    })
  }

  function markDelivered(botId, runId) {
    ensureOpen()
    nonEmpty(botId, 'botId')
    nonEmpty(runId, 'runId')
    return transact(() => {
      const row = get(
        `SELECT r.* FROM runs r JOIN workers w ON w.id = r.worker_id
         WHERE r.id = ? AND r.bot_id = ? AND w.deleted_at IS NULL`,
        runId, botId,
      )
      if (!row) throw notFound('run not found')
      const deliverable = OUTBOX_STATUSES.has(row.status)
        || (row.origin_work_id != null && (row.status === 'cancelled' || row.status === 'interrupted'))
      if (!deliverable) throw conflict(`run in status ${row.status} has no deliverable result`)
      if (row.delivered_at == null) {
        run('UPDATE runs SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL', Date.now(), runId)
      }
      const worker = readWorker(row.worker_id)
      const storedRun = readRun(runId)
      return { worker: workerRow(worker), run: runRow(storedRun) }
    })
  }

  function hasRunId(runId) {
    ensureOpen()
    if (typeof runId !== 'string' || runId === '') return false
    return Boolean(get('SELECT 1 AS present FROM runs WHERE id = ? LIMIT 1', runId))
  }

  function markWaitReady(botId, runId) {
    ensureOpen()
    nonEmpty(botId, 'botId')
    nonEmpty(runId, 'runId')
    return transact(() => {
      const changed = run('UPDATE runs SET wait_ready = 1 WHERE id = ? AND bot_id = ?', runId, botId)
      return Number(changed.changes) > 0
    })
  }

  function originWorkOfRun(botId, runId) {
    ensureOpen()
    nonEmpty(botId, 'botId')
    nonEmpty(runId, 'runId')
    const row = get('SELECT origin_work_id, wait_ready FROM runs WHERE id = ? AND bot_id = ?', runId, botId)
    if (!row) return null
    return { originWorkId: row.origin_work_id ?? null, waitReady: Boolean(row.wait_ready) }
  }

  function queuedRunsOfWorker(botId, workerId) {
    ensureOpen()
    nonEmpty(botId, 'botId')
    nonEmpty(workerId, 'workerId')
    return all(
      "SELECT id AS run_id, origin_work_id AS origin_work_id, wait_ready AS wait_ready FROM runs WHERE bot_id = ? AND worker_id = ? AND status = 'queued' ORDER BY seq ASC",
      botId, workerId,
    ).map(row => ({ runId: row.run_id, originWorkId: row.origin_work_id ?? null, waitReady: Boolean(row.wait_ready) }))
  }

  function boundRunsOfWorker(botId, workerId) {
    ensureOpen()
    nonEmpty(botId, 'botId')
    nonEmpty(workerId, 'workerId')
    return all(
      'SELECT id AS run_id, origin_work_id AS origin_work_id, status, delivered_at FROM runs WHERE bot_id = ? AND worker_id = ? AND origin_work_id IS NOT NULL ORDER BY seq ASC',
      botId, workerId,
    ).map(row => ({ runId: row.run_id, originWorkId: row.origin_work_id, status: row.status, delivered: row.delivered_at != null }))
  }

  function nonDeliveredBoundRuns() {
    ensureOpen()
    return all(
      `SELECT r.id AS run_id, r.bot_id AS bot_id, r.worker_id AS worker_id, w.item_id AS item_id,
              r.origin_work_id AS origin_work_id, r.status AS status, r.wait_ready AS wait_ready
       FROM runs r JOIN workers w ON w.id = r.worker_id
       WHERE w.deleted_at IS NULL AND r.origin_work_id IS NOT NULL AND r.delivered_at IS NULL
       ORDER BY r.seq ASC`,
    ).map(row => ({
      runId: row.run_id,
      botId: row.bot_id,
      workerId: row.worker_id,
      itemId: row.item_id,
      originWorkId: row.origin_work_id,
      status: row.status,
      waitReady: Boolean(row.wait_ready),
    }))
  }

  function cancelRunsForOriginWork(botId, workId, { runId } = {}) {
    ensureOpen()
    nonEmpty(botId, 'botId')
    nonEmpty(workId, 'workId')
    const targetRunId = runId === undefined ? null : nonEmpty(runId, 'runId')
    return transact(() => {
      const now = Date.now()
      const queuedRows = targetRunId !== null
        ? all("SELECT id, worker_id FROM runs WHERE bot_id = ? AND origin_work_id = ? AND id = ? AND status = 'queued'", botId, workId, targetRunId)
        : all("SELECT id, worker_id FROM runs WHERE bot_id = ? AND origin_work_id = ? AND status = 'queued'", botId, workId)
      const affectedWorkers = new Set()
      const cancelledQueuedRunIds = []
      for (const row of queuedRows) {
        run("UPDATE runs SET status = 'cancelled', result = NULL, wait_ready = 1, updated_at = ? WHERE id = ? AND status = 'queued'", now, row.id)
        cancelledQueuedRunIds.push(row.id)
        affectedWorkers.add(row.worker_id)
      }
      for (const workerId of affectedWorkers) {
        const updated = refreshWorker(workerId, now)
        if (updated) refreshItem(updated.item_id, now)
      }
      const runningRows = targetRunId !== null
        ? all(
            `SELECT r.id AS run_id, r.worker_id AS worker_id FROM runs r JOIN workers w ON w.id = r.worker_id
             WHERE r.bot_id = ? AND r.origin_work_id = ? AND r.id = ? AND r.status = 'running' AND w.deleted_at IS NULL`,
            botId, workId, targetRunId,
          )
        : all(
            `SELECT r.id AS run_id, r.worker_id AS worker_id FROM runs r JOIN workers w ON w.id = r.worker_id
             WHERE r.bot_id = ? AND r.origin_work_id = ? AND r.status = 'running' AND w.deleted_at IS NULL`,
            botId, workId,
          )
      return {
        cancelledQueuedRunIds,
        runningMatches: runningRows.map(row => ({ workerId: row.worker_id, runId: row.run_id })),
      }
    })
  }

  function recover({ holdInterruptedWrites = false } = {}) {
    ensureOpen()
    return transact(() => {
      const now = Date.now()
      const interrupted = []
      for (const row of all("SELECT * FROM runs WHERE status = 'running' ORDER BY seq ASC")) {
        run("UPDATE runs SET status = 'interrupted', updated_at = ? WHERE id = ? AND status = 'running'", now, row.id)
        interrupted.push(runRow(readRun(row.id)))
      }
      const changedWorkers = []
      const uncertain = new Set(interrupted.map(row => row.workerId))
      for (const worker of all('SELECT * FROM workers WHERE deleted_at IS NULL ORDER BY seq ASC')) {
        if (worker.status === 'paused' || worker.status === 'stopped') continue
        // A follow-up may depend on an edit that ran only partially. Hold
        // that queue in the same transaction that records the interruption.
        const next = holdInterruptedWrites && worker.mode === 'write' && uncertain.has(worker.id) && hasRun(worker.id, 'queued')
          ? 'paused' : deriveWorkerStatus(worker.id)
        if (next !== worker.status) {
          run('UPDATE workers SET status = ?, updated_at = ? WHERE id = ?', next, now, worker.id)
          changedWorkers.push(workerRow(readWorker(worker.id)))
        }
      }
      const changedItems = []
      for (const item of all("SELECT * FROM items WHERE status <> 'closed' ORDER BY seq ASC")) {
        const next = desiredItemStatus(item.id)
        if (next !== item.status) {
          run('UPDATE items SET status = ?, updated_at = ? WHERE id = ?', next, now, item.id)
          changedItems.push(itemRow(get('SELECT * FROM items WHERE id = ?', item.id)))
        }
      }
      return { items: changedItems, workers: changedWorkers, runs: interrupted }
    })
  }

  function commandCreate(botId, input) {
    const intent = createIntent(input)
    const cwd = nonEmpty(input.cwd, 'cwd')
    const { title, prompt, mode, model, itemId: requestedItemId, originWorkId, requestId } = intent
    const signature = createSignature(intent)

    return transact(() => {
      if (requestId) {
        const previous = get(
          'SELECT * FROM worker_idempotency WHERE bot_id = ? AND action = ? AND request_id = ?',
          botId, 'create', requestId,
        )
        if (previous) {
          if (previous.signature !== signature) throw conflict('requestId was already used with a different payload')
          return replayIdempotent(previous)
        }
      }
      const now = Date.now()
      let item
      if (requestedItemId) {
        item = readItem(requestedItemId, botId)
        if (!item) throw notFound('item not found')
        if (item.status === 'closed') throw conflict('item is closed')
      } else {
        const itemId = `itm_${randomUUID()}`
        run(
          'INSERT INTO items (id, bot_id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          itemId, botId, title, 'open', now, now,
        )
        item = get('SELECT * FROM items WHERE id = ?', itemId)
      }
      const workerId = `wrk_${randomUUID()}`
      run(
        `INSERT INTO workers
         (id, bot_id, item_id, title, session_id, cwd, mode, model, status, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'queued', NULL, ?, ?)`,
        workerId, botId, item.id, title, cwd, mode, model, now, now,
      )
      const runId = `run_${randomUUID()}`
      const waitReady = originWorkId === null ? 1 : 0
      run(
        `INSERT INTO runs
         (id, bot_id, worker_id, prompt, result, status, origin_work_id, wait_ready, delivered_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, 'queued', ?, ?, NULL, ?, ?)`,
        runId, botId, workerId, prompt, originWorkId, waitReady, now, now,
      )
      const freshItem = refreshItem(item.id, now)
      if (requestId) rememberRequest(botId, 'create', requestId, signature, workerId, item.id, runId, now)
      return {
        worker: workerRow(readWorker(workerId)),
        item: itemRow(freshItem),
        run: runRow(readRun(runId)),
      }
    })
  }

  function commandSend(botId, input) {
    const workerId = nonEmpty(input.workerId, 'workerId')
    const prompt = nonEmpty(input.prompt, 'prompt')
    const originWorkId = optionalText(input.originWorkId, 'originWorkId')
    const requestId = optionalRequestId(input.requestId)
    const signature = digestPayload({ v: 3, action: 'send', workerId, prompt, originWorkId })

    return transact(() => {
      if (requestId) {
        const previous = get(
          'SELECT * FROM worker_idempotency WHERE bot_id = ? AND action = ? AND request_id = ?',
          botId, 'send', requestId,
        )
        if (previous) {
          if (previous.signature !== signature) throw conflict('requestId was already used with a different payload')
          return replayIdempotent(previous)
        }
      }
      const worker = readLiveWorker(workerId, botId)
      if (!worker) throw notFound('worker not found')
      const item = readItem(worker.item_id, botId)
      if (!item) throw notFound('item not found')
      if (item.status === 'closed') throw conflict('item is closed')
      if (worker.status === 'stopped') throw conflict('worker is stopped')
      const now = Date.now()
      const runId = `run_${randomUUID()}`
      const waitReady = originWorkId === null ? 1 : 0
      run(
        `INSERT INTO runs
         (id, bot_id, worker_id, prompt, result, status, origin_work_id, wait_ready, delivered_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, 'queued', ?, ?, NULL, ?, ?)`,
        runId, botId, workerId, prompt, originWorkId, waitReady, now, now,
      )
      refreshWorker(workerId, now)
      const freshItem = refreshItem(worker.item_id, now)
      if (requestId) rememberRequest(botId, 'send', requestId, signature, workerId, worker.item_id, runId, now)
      return {
        worker: workerRow(readWorker(workerId)),
        item: itemRow(freshItem),
        run: runRow(readRun(runId)),
      }
    })
  }

  function commandPause(botId, input) {
    const workerId = nonEmpty(input.workerId, 'workerId')
    return transact(() => {
      const worker = readLiveWorker(workerId, botId)
      if (!worker) throw notFound('worker not found')
      const item = readItem(worker.item_id, botId)
      if (!item) throw notFound('item not found')
      if (item.status === 'closed') throw conflict('item is closed')
      if (worker.status === 'paused') throw conflict('worker is already paused')
      if (worker.status === 'stopped') throw conflict('worker is stopped')
      const now = Date.now()
      run("UPDATE workers SET status = 'paused', updated_at = ? WHERE id = ?", now, workerId)
      const freshItem = refreshItem(worker.item_id, now)
      const focused = focusRun(workerId)
      return {
        worker: workerRow(readWorker(workerId)),
        item: itemRow(freshItem),
        run: focused ? runRow(focused) : null,
      }
    })
  }

  function commandResume(botId, input) {
    const workerId = nonEmpty(input.workerId, 'workerId')
    return transact(() => {
      const worker = readLiveWorker(workerId, botId)
      if (!worker) throw notFound('worker not found')
      const item = readItem(worker.item_id, botId)
      if (!item) throw notFound('item not found')
      if (item.status === 'closed') throw conflict('item is closed')
      if (worker.status !== 'paused') throw conflict('worker is not paused')
      const now = Date.now()
      const next = deriveWorkerStatus(workerId)
      run('UPDATE workers SET status = ?, updated_at = ? WHERE id = ?', next, now, workerId)
      const freshItem = refreshItem(worker.item_id, now)
      const focused = focusRun(workerId)
      return {
        worker: workerRow(readWorker(workerId)),
        item: itemRow(freshItem),
        run: focused ? runRow(focused) : null,
      }
    })
  }

  function commandStop(botId, input) {
    const workerId = nonEmpty(input.workerId, 'workerId')
    return transact(() => {
      const worker = readLiveWorker(workerId, botId)
      if (!worker) throw notFound('worker not found')
      const item = readItem(worker.item_id, botId)
      if (!item) throw notFound('item not found')
      if (item.status === 'closed') throw conflict('item is closed')
      if (worker.status === 'stopped') throw conflict('worker is already stopped')
      const now = Date.now()
      run(
        "UPDATE runs SET status = 'cancelled', updated_at = ? WHERE worker_id = ? AND status = 'queued'",
        now, workerId,
      )
      run("UPDATE workers SET status = 'stopped', updated_at = ? WHERE id = ?", now, workerId)
      const freshItem = refreshItem(worker.item_id, now)
      const focused = focusRun(workerId)
      return {
        worker: workerRow(readWorker(workerId)),
        item: itemRow(freshItem),
        run: focused ? runRow(focused) : null,
      }
    })
  }

  function commandDelete(botId, input) {
    const workerId = nonEmpty(input.workerId, 'workerId')
    return transact(() => {
      const worker = readLiveWorker(workerId, botId)
      if (!worker) throw notFound('worker not found')
      if (hasRun(workerId, 'running')) throw conflict('worker still has a running run')
      const now = Date.now()
      const removed = latestRun(workerId)
      run('DELETE FROM runs WHERE worker_id = ?', workerId)
      run("UPDATE workers SET status = 'deleted', deleted_at = ?, updated_at = ? WHERE id = ?", now, now, workerId)
      const freshItem = refreshItem(worker.item_id, now)
      return {
        worker: workerRow(readWorker(workerId)),
        item: freshItem ? itemRow(freshItem) : null,
        run: removed ? runRow(removed) : null,
      }
    })
  }

  function commandClose(botId, input) {
    const itemId = nonEmpty(input.itemId, 'itemId')
    return transact(() => {
      const item = readItem(itemId, botId)
      if (!item) throw notFound('item not found')
      if (item.status === 'closed') throw conflict('item is already closed')
      const unfinished = get(
        `SELECT 1 AS present FROM runs r JOIN workers w ON w.id = r.worker_id
         WHERE w.item_id = ? AND w.deleted_at IS NULL AND r.status IN ('queued', 'running') LIMIT 1`,
        itemId,
      )
      if (unfinished) throw conflict('item still has queued or running work')
      const now = Date.now()
      run("UPDATE items SET status = 'closed', updated_at = ? WHERE id = ?", now, itemId)
      return { worker: null, item: itemRow(get('SELECT * FROM items WHERE id = ?', itemId)), run: null }
    })
  }

  function commandLimit(botId, input) {
    const limit = input.limit === undefined ? DEFAULT_CONCURRENCY_LIMIT : input.limit
    if (!Number.isInteger(limit) || limit < 1) throw invalid('limit must be a positive integer')
    return transact(() => {
      const now = Date.now()
      run(
        `INSERT INTO worker_limits (bot_id, max_running, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(bot_id) DO UPDATE SET max_running = excluded.max_running, updated_at = excluded.updated_at`,
        botId, limit, now,
      )
      return { worker: null, item: null, run: null, limit }
    })
  }

  function command(botId, input) {
    ensureOpen()
    nonEmpty(botId, 'botId')
    if (input === null || typeof input !== 'object' || Array.isArray(input)) throw invalid('command input must be an object')
    const action = input.action
    if (typeof action !== 'string' || !ACTIONS.has(action)) throw invalid('unknown worker action')
    switch (action) {
      case 'create': return commandCreate(botId, input)
      case 'send': return commandSend(botId, input)
      case 'pause': return commandPause(botId, input)
      case 'resume': return commandResume(botId, input)
      case 'stop': return commandStop(botId, input)
      case 'delete': return commandDelete(botId, input)
      case 'close': return commandClose(botId, input)
      case 'limit': return commandLimit(botId, input)
      default: throw invalid('unknown worker action')
    }
  }

  function claim(botId) {
    ensureOpen()
    nonEmpty(botId, 'botId')
    return transact(() => {
      const running = get("SELECT COUNT(*) AS count FROM runs WHERE bot_id = ? AND status = 'running'", botId)
      const limit = readLimit(botId)
      if (Number(running.count) >= limit) return null
      const candidate = get(
        `SELECT r.id AS run_id, r.worker_id AS worker_id
         FROM runs r
         JOIN workers w ON w.id = r.worker_id
         JOIN items i ON i.id = w.item_id
         WHERE r.bot_id = ? AND r.status = 'queued'
           AND COALESCE(r.wait_ready, 1) = 1
           AND w.bot_id = ? AND i.bot_id = ?
           AND w.deleted_at IS NULL
           AND w.status NOT IN ('paused', 'stopped')
           AND i.status <> 'closed'
           AND NOT EXISTS (
             SELECT 1 FROM runs active WHERE active.worker_id = w.id AND active.status = 'running'
           )
         ORDER BY r.created_at ASC, r.seq ASC
         LIMIT 1`,
        botId, botId, botId,
      )
      if (!candidate) return null
      const now = Date.now()
      const changed = run("UPDATE runs SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued'", now, candidate.run_id)
      if (Number(changed.changes) !== 1) throw conflict('run was claimed concurrently')
      const worker = readLiveWorker(candidate.worker_id, botId)
      if (!worker) throw conflict('worker disappeared during claim')
      run("UPDATE workers SET status = 'running', updated_at = ? WHERE id = ?", now, worker.id)
      const freshItem = refreshItem(worker.item_id, now)
      return {
        worker: workerRow(readWorker(worker.id)),
        item: itemRow(freshItem),
        run: runRow(readRun(candidate.run_id)),
      }
    })
  }

  function bind(botId, workerId, sessionId) {
    ensureOpen()
    nonEmpty(botId, 'botId')
    nonEmpty(workerId, 'workerId')
    nonEmpty(sessionId, 'sessionId')
    return transact(() => {
      const worker = readLiveWorker(workerId, botId)
      if (!worker) throw notFound('worker not found')
      if (worker.session_id === sessionId) {
        const item = get('SELECT * FROM items WHERE id = ?', worker.item_id)
        const focused = focusRun(workerId)
        return {
          worker: workerRow(worker),
          item: item ? itemRow(item) : null,
          run: focused ? runRow(focused) : null,
        }
      }
      const holder = get('SELECT id, deleted_at FROM workers WHERE session_id = ?', sessionId)
      if (holder) throw conflict('sessionId is already bound to a worker')
      const now = Date.now()
      run('UPDATE workers SET session_id = ?, updated_at = ? WHERE id = ?', sessionId, now, workerId)
      const item = get('SELECT * FROM items WHERE id = ?', worker.item_id)
      const focused = focusRun(workerId)
      return {
        worker: workerRow(readWorker(workerId)),
        item: item ? itemRow(item) : null,
        run: focused ? runRow(focused) : null,
      }
    })
  }

  function finish(botId, runId, status, result) {
    ensureOpen()
    nonEmpty(botId, 'botId')
    nonEmpty(runId, 'runId')
    if (typeof status !== 'string' || !FINISH_STATUSES.has(status)) throw invalid('finish status must be completed, failed or cancelled')
    let storedResult
    if (result === undefined || result === null) storedResult = null
    else if (typeof result === 'string') storedResult = result
    else throw invalid('finish result must be a string or null')

    return transact(() => {
      const storedRun = get(
        `SELECT r.*, w.status AS worker_status, w.deleted_at AS worker_deleted_at
         FROM runs r JOIN workers w ON w.id = r.worker_id
         WHERE r.id = ? AND r.bot_id = ?`,
        runId, botId,
      )
      if (!storedRun || storedRun.worker_deleted_at != null) throw notFound('run not found')
      if (storedRun.status !== 'running') throw conflict(`run is ${storedRun.status}, not running`)
      let finalStatus = status
      let finalResult = storedResult
      // A worker stopped after this run started is a cancellation fence: the
      // in-flight completion must never be recorded or delivered as done.
      if (storedRun.worker_status === 'stopped' && finalStatus !== 'cancelled') finalStatus = 'cancelled'
      if (finalStatus === 'cancelled') finalResult = null
      const now = Date.now()
      run('UPDATE runs SET status = ?, result = ?, updated_at = ? WHERE id = ?', finalStatus, finalResult, now, runId)
      const updatedWorker = refreshWorker(storedRun.worker_id, now)
      const freshItem = updatedWorker ? refreshItem(updatedWorker.item_id, now) : null
      return {
        worker: updatedWorker ? workerRow(updatedWorker) : null,
        item: freshItem ? itemRow(freshItem) : null,
        run: runRow(readRun(runId)),
      }
    })
  }

  function close() {
    if (closed) return
    closed = true
    try { db.close() } catch { /* already closed by the runtime */ }
  }

  return {
    snapshot,
    workers,
    replayCreate,
    command,
    claim,
    bind,
    finish,
    recover,
    close,
    workerOf,
    pendingResults,
    markDelivered,
    hasRunId,
    markWaitReady,
    originWorkOfRun,
    queuedRunsOfWorker,
    boundRunsOfWorker,
    nonDeliveredBoundRuns,
    cancelRunsForOriginWork,
  }
}
