// Independent SQLite storage (gateway.sqlite v3, 9 active tables) and config.json helpers
// for the pure Remote MCP dk-dsh-edge-gateway addon using Node 24's `node:sqlite`.
// Decoupled from `coordination.sqlite` and zero outbound push tables are active.
import { timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const GATEWAY_SCHEMA_VERSION = 5
export const ACTIVE_TABLE_NAMES = Object.freeze([
  'users',
  'tokens',
  'bot_grants',
  'threads',
  'runs',
  'idempotency_keys',
  'audit_logs',
  'oauth_clients',
  'oauth_requests',
  'uploads',
  'thread_files',
  'transfer_tickets',
])
export const ACTIVE_RUN_STATUSES = Object.freeze([
  'queued',
  'running',
  'delegating',
  'waiting_approval',
  'needs_input',
  'paused_verification',
  'stopping',
])
export const TERMINAL_RUN_STATUSES = Object.freeze([
  'completed',
  'failed',
  'stopped',
])
const VALID_RUN_STATUSES = new Set([
  ...ACTIVE_RUN_STATUSES,
  ...TERMINAL_RUN_STATUSES,
  'waiting_human',
])
const LEGACY_STATUS_MAP = new Map([
  ['done', 'completed'],
  ['cancelled', 'stopped'],
  ['canceled', 'stopped'],
  ['error', 'failed'],
  ['pending', 'queued'],
  ['paused', 'paused_verification'],
])
const ACTIVE_STATUS_SQL = ACTIVE_RUN_STATUSES.map(s => `'${s}'`).join(', ')
const NON_LEGACY_RUN_FILTER = "legacy_readonly = 0 AND thread_id IS NOT NULL AND bot_id != '' AND root_work_id IS NOT NULL"
const LEGACY_TABLES = ['users', 'runs', 'tokens', 'bot_grants', 'push_targets', 'web_sessions', 'bot_owners']
const ALLOWED_CONFIG_KEYS = new Set([
  'enabled',
  'host',
  'port',
  'dbPath',
  'publicBaseUrl',
  'trustedProxy',
  'onlyWhenWritable',
  'accessPasscode',
])
const MAX_AUDIT_ROWS = 10_000
const AUDIT_PRUNE_CHECK_EVERY = 200

function resolveDshHome(dshHome = process.env.DSH_HOME) {
  return typeof dshHome === 'string' && dshHome.trim() !== ''
    ? dshHome.trim()
    : join(process.env.HOME || '.', '.dsh')
}

export function defaultGatewayDir(dshHome) {
  return join(resolveDshHome(dshHome), 'dk-dsh-gateway')
}

export function defaultGatewayAddonDir(dshHome) {
  return join(defaultGatewayDir(dshHome), 'addon')
}

export function defaultGatewayDbPath(dshHome) {
  return join(defaultGatewayDir(dshHome), 'gateway.sqlite')
}

export function defaultGatewayConfigPath(dshHome) {
  return join(defaultGatewayDir(dshHome), 'config.json')
}

export function validateHttpsPublicBaseUrl(raw) {
  if (raw === null || raw === undefined || raw === '') return null
  if (typeof raw !== 'string') throw new Error('publicBaseUrl must be an HTTPS URL string or null')
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (trimmed === '') return null
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('publicBaseUrl must be a valid HTTPS URL')
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('publicBaseUrl must use HTTPS')
  }
  if (parsed.username || parsed.password) {
    throw new Error('publicBaseUrl must not contain credentials')
  }
  if (parsed.search || parsed.hash) {
    throw new Error('publicBaseUrl must not contain query parameters or fragments')
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '')
}

export function validateAccessPasscode(raw) {
  if (raw === null || raw === undefined || raw === '') return null
  if (typeof raw !== 'string') throw new Error('accessPasscode must be a string or null')
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (trimmed.length < 4 || trimmed.length > 32 || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    throw new Error('accessPasscode must be 4 to 32 printable characters')
  }
  return trimmed
}

export function sanitizeGatewayConfig(raw) {
  const src = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {}
  for (const key of ALLOWED_CONFIG_KEYS) {
    if (src[key] === undefined) continue
    out[key] = src[key]
  }
  if (out.publicBaseUrl !== undefined) {
    try {
      out.publicBaseUrl = validateHttpsPublicBaseUrl(out.publicBaseUrl)
    } catch {
      delete out.publicBaseUrl
    }
  }
  if (out.accessPasscode !== undefined) {
    try {
      const valid = validateAccessPasscode(out.accessPasscode)
      if (valid === null) delete out.accessPasscode
      else out.accessPasscode = valid
    } catch {
      delete out.accessPasscode
    }
  }
  if (out.trustedProxy !== undefined) {
    out.trustedProxy = out.trustedProxy === true
  }
  if (out.onlyWhenWritable !== undefined) {
    out.onlyWhenWritable = out.onlyWhenWritable !== false
  }
  return out
}

export function readGatewayConfig(configPath = defaultGatewayConfigPath()) {
  if (!existsSync(configPath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
    return sanitizeGatewayConfig(parsed)
  } catch {
    return {}
  }
}

export function writeGatewayConfig(configPath = defaultGatewayConfigPath(), patch = {}) {
  const dir = dirname(configPath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const safePatch = patch !== null && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}
  const merged = { ...readGatewayConfig(configPath) }
  for (const key of ALLOWED_CONFIG_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(safePatch, key)) continue
    if (key === 'publicBaseUrl') {
      merged.publicBaseUrl = validateHttpsPublicBaseUrl(safePatch.publicBaseUrl)
    } else if (key === 'accessPasscode') {
      const valid = validateAccessPasscode(safePatch.accessPasscode)
      if (valid === null) delete merged.accessPasscode
      else merged.accessPasscode = valid
    } else if (key === 'trustedProxy') {
      merged.trustedProxy = Boolean(safePatch.trustedProxy)
    } else if (key === 'onlyWhenWritable') {
      merged.onlyWhenWritable = safePatch.onlyWhenWritable !== false
    } else if (safePatch[key] !== undefined) {
      merged[key] = safePatch[key]
    }
  }
  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 })
  try { chmodSync(tmpPath, 0o600) } catch { /* ignore on non-POSIX */ }
  renameSync(tmpPath, configPath)
  try { chmodSync(configPath, 0o600) } catch { /* ignore on non-POSIX */ }
  return merged
}

const V2_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    rate_limit_per_min INTEGER NOT NULL DEFAULT 30,
    daily_quota INTEGER NOT NULL DEFAULT 200,
    max_concurrent_runs INTEGER NOT NULL DEFAULT 4,
    pin_salt TEXT,
    pin_hash TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label TEXT NOT NULL DEFAULT '',
    token_hash TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    revoked_at INTEGER,
    last_used_at INTEGER,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bot_grants (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, bot_id)
  );

  CREATE TABLE IF NOT EXISTS threads (
    thread_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL,
    thread_key TEXT NOT NULL DEFAULT 'default',
    session_id TEXT,
    session_epoch INTEGER NOT NULL DEFAULT 0,
    logical_address TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    last_seq INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    archived_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL,
    bot_name TEXT NOT NULL DEFAULT '',
    thread_id TEXT REFERENCES threads(thread_id) ON DELETE SET NULL,
    root_work_id TEXT,
    session_id TEXT,
    session_epoch INTEGER,
    request_id TEXT NOT NULL UNIQUE,
    turn INTEGER,
    state_version INTEGER NOT NULL DEFAULT 0,
    legacy_readonly INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN (
      'queued', 'running', 'delegating', 'waiting_approval', 'needs_input',
      'paused_verification', 'stopping', 'completed', 'failed', 'stopped', 'waiting_human'
    )),
    needs_input_json TEXT,
    approval_summary_json TEXT,
    reply_text TEXT NOT NULL DEFAULT '',
    cursor TEXT,
    error_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS idempotency_keys (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scope TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'settled')),
    resource_id TEXT,
    response_status INTEGER,
    response_json TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, scope, idempotency_key)
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    user_id TEXT,
    token_id TEXT,
    ip TEXT,
    method TEXT NOT NULL,
    path TEXT NOT NULL,
    status INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL
  );
`

const V2_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS idx_tokens_user ON tokens(user_id);
  CREATE INDEX IF NOT EXISTS idx_bot_grants_bot ON bot_grants(bot_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_active_key
    ON threads (user_id, bot_id, thread_key)
    WHERE archived_at IS NULL;
  CREATE INDEX IF NOT EXISTS idx_threads_session ON threads(session_id) WHERE session_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_threads_user_updated ON threads(user_id, updated_at DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_thread_active
    ON runs (thread_id)
    WHERE thread_id IS NOT NULL AND legacy_readonly = 0
      AND status IN (${ACTIVE_STATUS_SQL});
  CREATE INDEX IF NOT EXISTS idx_runs_user_created ON runs(user_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_runs_root_work ON runs(root_work_id) WHERE root_work_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_idem_expires ON idempotency_keys(expires_at);
`

const V3_OAUTH_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS oauth_clients (
    client_id TEXT PRIMARY KEY,
    client_name TEXT NOT NULL DEFAULT 'MCP Client',
    redirect_uris_json TEXT NOT NULL,
    client_ip TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS oauth_requests (
    request_id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    client_name TEXT NOT NULL DEFAULT '',
    redirect_uri TEXT NOT NULL,
    state TEXT,
    code_challenge TEXT NOT NULL,
    flow_type TEXT NOT NULL DEFAULT 'oauth_code',
    pending_pin_salt TEXT,
    pending_pin_hash TEXT,
    scope TEXT NOT NULL DEFAULT 'mcp:tools',
    resource TEXT,
    applicant_name TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    client_ip TEXT,
    poll_secret_hash TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'exchanged')),
    approved_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    approved_bot_ids_json TEXT,
    deny_reason TEXT,
    code_hash TEXT UNIQUE,
    code_issued_at INTEGER,
    code_expires_at INTEGER,
    code_used_at INTEGER,
    issued_token_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
`

const V3_OAUTH_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS idx_oauth_requests_status_created ON oauth_requests(status, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_oauth_requests_expires ON oauth_requests(expires_at);
  CREATE INDEX IF NOT EXISTS idx_oauth_clients_created ON oauth_clients(created_at);
`

const V5_ATTACHMENTS_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS uploads (
    upload_id TEXT PRIMARY KEY,
    attachment_id TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_id TEXT,
    filename TEXT NOT NULL,
    mime TEXT NOT NULL DEFAULT 'application/octet-stream',
    kind TEXT NOT NULL CHECK (kind IN ('image', 'file')),
    status TEXT NOT NULL CHECK (status IN ('uploading', 'ready', 'consumed', 'aborted', 'expired')),
    expected_bytes INTEGER,
    received_bytes INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT,
    storage_path TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER,
    consumed_run_id TEXT
  );

  CREATE TABLE IF NOT EXISTS thread_files (
    file_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL,
    source_key TEXT NOT NULL,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('presented', 'image', 'file')),
    session_id TEXT NOT NULL,
    seq INTEGER,
    item_index INTEGER NOT NULL DEFAULT 0,
    attachment_id TEXT,
    name TEXT NOT NULL,
    mime TEXT NOT NULL DEFAULT 'application/octet-stream',
    size INTEGER NOT NULL DEFAULT 0,
    role TEXT NOT NULL DEFAULT 'bot',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (user_id, thread_id, source_key)
  );

  CREATE TABLE IF NOT EXISTS transfer_tickets (
    ticket_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_id TEXT,
    purpose TEXT NOT NULL CHECK (purpose IN ('upload', 'download')),
    target_id TEXT NOT NULL,
    single_use INTEGER NOT NULL DEFAULT 0,
    used_at INTEGER,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
`

const V5_ATTACHMENTS_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS idx_uploads_user_status ON uploads(user_id, status);
  CREATE INDEX IF NOT EXISTS idx_uploads_expires ON uploads(expires_at);
  CREATE INDEX IF NOT EXISTS idx_thread_files_user_thread ON thread_files(user_id, thread_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_transfer_tickets_target ON transfer_tickets(purpose, target_id);
  CREATE INDEX IF NOT EXISTS idx_transfer_tickets_expires ON transfer_tickets(expires_at);
`

function tableNamesOf(db) {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
  return new Set(rows.map(r => r.name))
}

function tableColumnsOf(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name))
}

function normalizeLegacyStatus(rawStatus, existingErrorJson) {
  const trimmed = typeof rawStatus === 'string' ? rawStatus.trim() : ''
  if (VALID_RUN_STATUSES.has(trimmed)) {
    return { status: trimmed, errorJson: existingErrorJson ?? null }
  }
  const lower = trimmed.toLowerCase()
  const mapped = LEGACY_STATUS_MAP.get(lower)
  let errObj = null
  if (typeof existingErrorJson === 'string' && existingErrorJson.trim() !== '') {
    try {
      const parsed = JSON.parse(existingErrorJson)
      errObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed
        : { message: String(parsed) }
    } catch {
      errObj = { message: existingErrorJson }
    }
  }
  if (mapped) {
    return {
      status: mapped,
      errorJson: JSON.stringify({
        ...(errObj ?? { code: 'legacy/mapped-status', message: `Migrated legacy status "${trimmed}"` }),
        legacyOriginalStatus: trimmed,
      }),
    }
  }
  return {
    status: 'failed',
    errorJson: JSON.stringify({
      ...(errObj ?? { code: 'legacy/unsupported-status', message: `Unsupported legacy status "${trimmed}" preserved as failed` }),
      legacyOriginalStatus: trimmed,
    }),
  }
}

function rebuildLegacyBotGrants(db) {
  const cols = tableColumnsOf(db, 'bot_grants')
  if (!cols.has('shared') && !cols.has('session_mode') && cols.has('created_at')) return
  const hasCreated = cols.has('created_at')
  db.exec(`
    DROP TABLE IF EXISTS bot_grants_v2;
    CREATE TABLE bot_grants_v2 (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, bot_id)
    );
  `)
  const now = Date.now()
  if (hasCreated) {
    db.exec('INSERT OR IGNORE INTO bot_grants_v2 (user_id, bot_id, created_at) SELECT user_id, bot_id, COALESCE(created_at, ' + now + ') FROM bot_grants')
  } else {
    db.exec('INSERT OR IGNORE INTO bot_grants_v2 (user_id, bot_id, created_at) SELECT user_id, bot_id, ' + now + ' FROM bot_grants')
  }
  db.exec('DROP TABLE bot_grants; ALTER TABLE bot_grants_v2 RENAME TO bot_grants;')
}

function rebuildLegacyRuns(db) {
  const cols = tableColumnsOf(db, 'runs')
  const orderCol = cols.has('created_at') ? 'created_at ASC, rowid ASC' : 'rowid ASC'
  const selectParts = [
    'run_id',
    'user_id',
    'bot_id',
    cols.has('bot_name') ? "COALESCE(bot_name, '') AS bot_name" : "'' AS bot_name",
    cols.has('request_id') ? "COALESCE(request_id, '') AS request_id" : "'' AS request_id",
    cols.has('session_id') ? 'session_id' : 'NULL AS session_id',
    cols.has('turn') ? 'turn' : 'NULL AS turn',
    cols.has('status') ? "COALESCE(status, 'failed') AS status" : "'failed' AS status",
    cols.has('reply_text') ? "COALESCE(reply_text, '') AS reply_text" : "'' AS reply_text",
    cols.has('cursor') ? 'cursor' : 'NULL AS cursor',
    cols.has('error_json') ? 'error_json' : 'NULL AS error_json',
    cols.has('created_at') ? 'created_at' : '0 AS created_at',
    cols.has('updated_at') ? 'updated_at' : '0 AS updated_at',
  ]
  const legacyRows = db.prepare(`SELECT ${selectParts.join(', ')} FROM runs ORDER BY ${orderCol}`).all()

  db.exec(`
    DROP INDEX IF EXISTS idx_runs_thread_active;
    DROP INDEX IF EXISTS idx_runs_user_created;
    DROP INDEX IF EXISTS idx_runs_root_work;
    DROP INDEX IF EXISTS idx_runs_bot_status;
    DROP INDEX IF EXISTS idx_runs_request;
    DROP TABLE IF EXISTS runs_v2;
    CREATE TABLE runs_v2 (
      run_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL,
      bot_name TEXT NOT NULL DEFAULT '',
      thread_id TEXT REFERENCES threads(thread_id) ON DELETE SET NULL,
      root_work_id TEXT,
      session_id TEXT,
      session_epoch INTEGER,
      request_id TEXT NOT NULL UNIQUE,
      turn INTEGER,
      state_version INTEGER NOT NULL DEFAULT 0,
      legacy_readonly INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN (
        'queued', 'running', 'delegating', 'waiting_approval', 'needs_input',
        'paused_verification', 'stopping', 'completed', 'failed', 'stopped', 'waiting_human'
      )),
      needs_input_json TEXT,
      approval_summary_json TEXT,
      reply_text TEXT NOT NULL DEFAULT '',
      cursor TEXT,
      error_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `)

  const insertV2 = db.prepare(`
    INSERT INTO runs_v2 (
      run_id, user_id, bot_id, bot_name, thread_id, root_work_id, session_id, session_epoch,
      request_id, turn, state_version, legacy_readonly, status, needs_input_json,
      approval_summary_json, reply_text, cursor, error_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, NULL, NULL, ?, NULL, ?, ?, 0, 1, ?, NULL, NULL, ?, ?, ?, ?, ?)
  `)

  const seenRequestIds = new Set()
  const now = Date.now()
  for (const row of legacyRows) {
    const rawReqId = typeof row.request_id === 'string' ? row.request_id.trim() : ''
    let requestId = rawReqId !== '' ? rawReqId : `legacy__empty_${row.run_id}`
    if (seenRequestIds.has(requestId)) {
      let candidate = `${requestId}__dup_${row.run_id}`
      let n = 1
      while (seenRequestIds.has(candidate)) {
        candidate = `${requestId}__dup_${row.run_id}_${n}`
        n += 1
      }
      requestId = candidate
    }
    seenRequestIds.add(requestId)
    const { status, errorJson } = normalizeLegacyStatus(row.status, row.error_json)
    const createdAt = Number.isFinite(row.created_at) && row.created_at > 0 ? Math.trunc(row.created_at) : now
    const updatedAt = Number.isFinite(row.updated_at) && row.updated_at > 0 ? Math.trunc(row.updated_at) : createdAt
    insertV2.run(
      row.run_id,
      row.user_id,
      row.bot_id,
      row.bot_name ?? '',
      row.session_id ?? null,
      requestId,
      Number.isInteger(row.turn) ? row.turn : null,
      status,
      row.reply_text ?? '',
      row.cursor ?? null,
      errorJson,
      createdAt,
      updatedAt,
    )
  }

  db.exec('DROP TABLE runs; ALTER TABLE runs_v2 RENAME TO runs;')
}

function migrateSchema(db) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const userVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
    if (userVersion > GATEWAY_SCHEMA_VERSION) {
      throw new Error(`Unsupported gateway.sqlite schema user_version=${userVersion} (max supported: ${GATEWAY_SCHEMA_VERSION}); refusing to open.`)
    }
    if (userVersion === GATEWAY_SCHEMA_VERSION) {
      db.exec('COMMIT')
      return
    }

    if (userVersion < 2) {
      const tables = tableNamesOf(db)
      const hasLegacyTables = LEGACY_TABLES.some(name => tables.has(name))

      if (userVersion === 0 && !hasLegacyTables) {
        // Case (a): fresh empty database -> create v2 schema and indexes cleanly.
        db.exec(V2_TABLES_SQL)
        db.exec(V2_INDEXES_SQL)
      } else {
        // Case (b): real legacy DB (user_version IN (0, 1) with existing tables).
        // Legacy tables push_targets / web_sessions / bot_owners are left untouched as read-only deprecated artifacts.
        db.exec(V2_TABLES_SQL)
        const afterTables = tableNamesOf(db)
        if (afterTables.has('bot_grants')) {
          rebuildLegacyBotGrants(db)
        }
        if (afterTables.has('runs')) {
          // Strictly rebuild runs BEFORE creating new indexes referencing v2 columns.
          rebuildLegacyRuns(db)
        }
        db.exec(V2_INDEXES_SQL)
      }
    }

    // Upgrade to v3: add OAuth 2.1 client registration and approval request tables.
    db.exec(V3_OAUTH_TABLES_SQL)
    db.exec(V3_OAUTH_INDEXES_SQL)

    // Upgrade to v4: add member PIN hashes and device pairing flow metadata.
    const userCols = tableColumnsOf(db, 'users')
    if (!userCols.has('pin_salt')) db.exec('ALTER TABLE users ADD COLUMN pin_salt TEXT')
    if (!userCols.has('pin_hash')) db.exec('ALTER TABLE users ADD COLUMN pin_hash TEXT')
    const reqCols = tableColumnsOf(db, 'oauth_requests')
    if (!reqCols.has('flow_type')) db.exec("ALTER TABLE oauth_requests ADD COLUMN flow_type TEXT NOT NULL DEFAULT 'oauth_code'")
    if (!reqCols.has('pending_pin_salt')) db.exec('ALTER TABLE oauth_requests ADD COLUMN pending_pin_salt TEXT')
    if (!reqCols.has('pending_pin_hash')) db.exec('ALTER TABLE oauth_requests ADD COLUMN pending_pin_hash TEXT')

    // Upgrade to v5: add staged uploads, discoverable thread files, and scoped transfer tickets.
    db.exec(V5_ATTACHMENTS_TABLES_SQL)
    db.exec(V5_ATTACHMENTS_INDEXES_SQL)

    const fkErrors = db.prepare('PRAGMA foreign_key_check').all()
    if (fkErrors.length > 0) {
      const sample = fkErrors[0]
      throw new Error(`gateway.sqlite foreign_key_check failed on table "${sample.table}" rowid=${sample.rowid} (parent "${sample.parent}")`)
    }
    db.exec(`PRAGMA user_version = ${GATEWAY_SCHEMA_VERSION}`)
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* ignore rollback failure */ }
    throw err
  }
}

function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length % 2 !== 0) return false
  try {
    const bufA = Buffer.from(a, 'hex')
    const bufB = Buffer.from(b, 'hex')
    if (bufA.length !== bufB.length) return false
    return timingSafeEqual(bufA, bufB)
  } catch {
    return false
  }
}

function sanitizeOAuthRequest(row) {
  if (!row) return null
  let approvedBotIds = []
  if (typeof row.approved_bot_ids_json === 'string' && row.approved_bot_ids_json.trim() !== '') {
    try {
      const parsed = JSON.parse(row.approved_bot_ids_json)
      if (Array.isArray(parsed)) approvedBotIds = parsed
    } catch { approvedBotIds = [] }
  }
  return {
    requestId: row.request_id,
    clientId: row.client_id,
    clientName: row.client_name ?? '',
    redirectUri: row.redirect_uri,
    scope: row.scope ?? 'mcp:tools',
    resource: row.resource ?? null,
    flowType: row.flow_type || 'oauth_code',
    hasPendingPin: Boolean(row.pending_pin_salt && row.pending_pin_hash),
    applicantName: row.applicant_name,
    note: row.note ?? '',
    clientIp: row.client_ip ?? null,
    status: row.status,
    approvedUserId: row.approved_user_id ?? null,
    approvedBotIds,
    denyReason: row.deny_reason ?? null,
    issuedTokenId: row.issued_token_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at > 0 ? row.expires_at : null,
  }
}

export function createGatewayStore(dbPath) {
  const dir = dirname(dbPath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(dbPath)
  try {
    try { chmodSync(dbPath, 0o600) } catch { /* ignore on non-POSIX */ }
    // Set busy_timeout FIRST so concurrent CLI/gateway startup waits instead of failing on WAL init.
    db.exec('PRAGMA busy_timeout = 5000;')
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        db.exec('PRAGMA journal_mode = WAL;')
        break
      } catch (err) {
        if (attempt === 4 || !/locked|busy/i.test(String(err?.message ?? ''))) throw err
      }
    }
    db.exec('PRAGMA foreign_keys = ON;')
    migrateSchema(db)
  } catch (err) {
    try { db.close() } catch { /* ignore close error */ }
    throw err
  }

  let closed = false
  let txDepth = 0

  function inTx(fn) {
    if (txDepth > 0) return fn()
    db.exec('BEGIN IMMEDIATE')
    txDepth += 1
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* ignore rollback error */ }
      throw err
    } finally {
      txDepth -= 1
    }
  }

  const stmts = {
    insertUser: db.prepare(`
      INSERT INTO users (id, name, enabled, rate_limit_per_min, daily_quota, max_concurrent_runs, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    updateUser: db.prepare(`
      UPDATE users
      SET name = ?, rate_limit_per_min = ?, daily_quota = ?, max_concurrent_runs = ?, updated_at = ?
      WHERE id = ?
    `),
    getUser: db.prepare('SELECT * FROM users WHERE id = ?'),
    listUsers: db.prepare('SELECT * FROM users ORDER BY created_at ASC, id ASC'),
    setUserEnabled: db.prepare('UPDATE users SET enabled = ?, updated_at = ? WHERE id = ?'),

    insertToken: db.prepare(`
      INSERT INTO tokens (id, user_id, label, token_hash, token_prefix, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
    getTokenById: db.prepare('SELECT id, user_id, label, token_prefix, revoked_at, last_used_at, created_at FROM tokens WHERE id = ?'),
    getTokenByHash: db.prepare('SELECT * FROM tokens WHERE token_hash = ?'),
    listTokens: db.prepare('SELECT id, user_id, label, token_prefix, revoked_at, last_used_at, created_at FROM tokens ORDER BY created_at DESC'),
    listTokensByUser: db.prepare('SELECT id, user_id, label, token_prefix, revoked_at, last_used_at, created_at FROM tokens WHERE user_id = ? ORDER BY created_at DESC'),
    revokeToken: db.prepare('UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'),
    touchToken: db.prepare('UPDATE tokens SET last_used_at = ? WHERE id = ?'),

    insertGrantIfAbsent: db.prepare(`
      INSERT INTO bot_grants (user_id, bot_id, created_at)
      VALUES (?, ?, ?)
      ON CONFLICT (user_id, bot_id) DO NOTHING
    `),
    deleteGrant: db.prepare('DELETE FROM bot_grants WHERE user_id = ? AND bot_id = ?'),
    deleteGrantsByBot: db.prepare('DELETE FROM bot_grants WHERE bot_id = ?'),
    getGrant: db.prepare('SELECT * FROM bot_grants WHERE user_id = ? AND bot_id = ?'),
    listGrantsByUser: db.prepare('SELECT * FROM bot_grants WHERE user_id = ? ORDER BY created_at ASC, bot_id ASC'),
    listGrantsByBot: db.prepare('SELECT * FROM bot_grants WHERE bot_id = ? ORDER BY user_id ASC'),
    listAllGrants: db.prepare('SELECT * FROM bot_grants ORDER BY user_id ASC, bot_id ASC'),

    insertThread: db.prepare(`
      INSERT INTO threads (
        thread_id, user_id, bot_id, thread_key, session_id, session_epoch,
        logical_address, title, last_seq, created_at, updated_at, archived_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `),
    getThreadById: db.prepare('SELECT * FROM threads WHERE thread_id = ?'),
    getActiveThread: db.prepare(`
      SELECT * FROM threads
      WHERE user_id = ? AND bot_id = ? AND thread_key = ? AND archived_at IS NULL
      LIMIT 1
    `),
    updateThread: db.prepare(`
      UPDATE threads
      SET session_id = COALESCE(?, session_id),
          session_epoch = CASE WHEN ? IS NOT NULL THEN ? ELSE session_epoch END,
          title = CASE WHEN ? IS NOT NULL THEN ? ELSE title END,
          last_seq = COALESCE(?, last_seq),
          updated_at = ?
      WHERE thread_id = ? AND archived_at IS NULL
    `),
    archiveThread: db.prepare('UPDATE threads SET archived_at = ?, updated_at = ? WHERE thread_id = ? AND archived_at IS NULL'),
    archiveThreadsByBot: db.prepare('UPDATE threads SET archived_at = ?, updated_at = ? WHERE bot_id = ? AND archived_at IS NULL'),

    insertRun: db.prepare(`
      INSERT INTO runs (
        run_id, user_id, bot_id, bot_name, thread_id, root_work_id, session_id, session_epoch,
        request_id, turn, state_version, legacy_readonly, status, needs_input_json,
        approval_summary_json, reply_text, cursor, error_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getRunById: db.prepare(`SELECT * FROM runs WHERE run_id = ? AND ${NON_LEGACY_RUN_FILTER}`),
    getRunForUser: db.prepare(`SELECT * FROM runs WHERE run_id = ? AND user_id = ? AND ${NON_LEGACY_RUN_FILTER}`),
    getRunByRequestId: db.prepare(`SELECT * FROM runs WHERE request_id = ? AND ${NON_LEGACY_RUN_FILTER}`),
    getRunByRootWorkId: db.prepare(`SELECT * FROM runs WHERE root_work_id = ? AND ${NON_LEGACY_RUN_FILTER}`),
    getActiveRunByThread: db.prepare(`
      SELECT * FROM runs
      WHERE thread_id = ? AND ${NON_LEGACY_RUN_FILTER} AND status IN (${ACTIVE_STATUS_SQL})
      LIMIT 1
    `),
    getLatestRunByThread: db.prepare(`
      SELECT * FROM runs
      WHERE thread_id = ? AND ${NON_LEGACY_RUN_FILTER}
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `),
    listActiveRunsByBot: db.prepare(`
      SELECT * FROM runs
      WHERE bot_id = ? AND ${NON_LEGACY_RUN_FILTER} AND status IN (${ACTIVE_STATUS_SQL})
      ORDER BY created_at ASC
    `),
    listNonTerminalRuns: db.prepare(`
      SELECT * FROM runs
      WHERE ${NON_LEGACY_RUN_FILTER} AND status IN (${ACTIVE_STATUS_SQL})
      ORDER BY created_at ASC
    `),
    countActiveRunsByUser: db.prepare(`
      SELECT COUNT(*) AS cnt FROM runs
      WHERE user_id = ? AND ${NON_LEGACY_RUN_FILTER} AND status IN (${ACTIVE_STATUS_SQL})
    `),
    countRunsByUserSince: db.prepare(`
      SELECT COUNT(*) AS cnt FROM runs
      WHERE user_id = ? AND ${NON_LEGACY_RUN_FILTER} AND request_id NOT LIKE 'ext-admin:%' AND created_at >= ?
    `),
    updateRun: db.prepare(`
      UPDATE runs
      SET session_id = ?,
          session_epoch = ?,
          turn = ?,
          state_version = ?,
          status = ?,
          needs_input_json = ?,
          approval_summary_json = ?,
          reply_text = ?,
          cursor = ?,
          error_json = ?,
          updated_at = ?
      WHERE run_id = ? AND ${NON_LEGACY_RUN_FILTER}
    `),

    getIdempotencyKey: db.prepare(`
      SELECT * FROM idempotency_keys
      WHERE user_id = ? AND scope = ? AND idempotency_key = ?
    `),
    insertIdempotencyKey: db.prepare(`
      INSERT INTO idempotency_keys (
        user_id, scope, idempotency_key, payload_hash, status,
        resource_id, response_status, response_json, created_at, expires_at
      ) VALUES (?, ?, ?, ?, 'pending', ?, NULL, NULL, ?, ?)
    `),
    settleIdempotencyKey: db.prepare(`
      UPDATE idempotency_keys
      SET status = 'settled',
          resource_id = COALESCE(?, resource_id),
          response_status = ?,
          response_json = ?
      WHERE user_id = ? AND scope = ? AND idempotency_key = ?
    `),
    settleIdempotencyByResource: db.prepare(`
      UPDATE idempotency_keys
      SET status = 'settled',
          response_status = ?,
          response_json = ?
      WHERE user_id = ? AND scope = ? AND resource_id = ? AND status = 'pending'
    `),
    deleteIdempotencyKey: db.prepare(`
      DELETE FROM idempotency_keys
      WHERE user_id = ? AND scope = ? AND idempotency_key = ?
    `),
    pruneExpiredIdempotency: db.prepare('DELETE FROM idempotency_keys WHERE expires_at <= ?'),

    insertAudit: db.prepare(`
      INSERT INTO audit_logs (ts, user_id, token_id, ip, method, path, status, duration_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    pruneAudit: db.prepare(`
      DELETE FROM audit_logs WHERE id <= (
        SELECT id FROM audit_logs ORDER BY id DESC LIMIT 1 OFFSET ?
      )
    `),
  }

  let auditCounter = 0

  const safeParseJson = (raw) => {
    if (typeof raw !== 'string' || raw === '') return null
    try { return JSON.parse(raw) } catch { return null }
  }

  const mapUser = row => row ? {
    id: row.id,
    name: row.name,
    enabled: row.enabled === 1,
    rateLimitPerMin: row.rate_limit_per_min,
    dailyQuota: row.daily_quota,
    maxConcurrentRuns: row.max_concurrent_runs,
    hasPin: Boolean(row.pin_salt && row.pin_hash),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  } : null

  const mapToken = row => row ? {
    id: row.id,
    userId: row.user_id,
    label: row.label,
    tokenPrefix: row.token_prefix,
    revokedAt: row.revoked_at ?? null,
    lastUsedAt: row.last_used_at ?? null,
    createdAt: row.created_at,
  } : null

  const mapThread = row => row ? {
    threadId: row.thread_id,
    userId: row.user_id,
    botId: row.bot_id,
    threadKey: row.thread_key,
    sessionId: row.session_id ?? null,
    sessionEpoch: row.session_epoch ?? 0,
    logicalAddress: row.logical_address,
    title: row.title ?? '',
    lastSeq: row.last_seq ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at ?? null,
  } : null

  const mapRun = row => row ? {
    runId: row.run_id,
    userId: row.user_id,
    botId: row.bot_id,
    botName: row.bot_name,
    threadId: row.thread_id ?? null,
    rootWorkId: row.root_work_id ?? null,
    sessionId: row.session_id ?? null,
    sessionEpoch: row.session_epoch ?? null,
    requestId: row.request_id,
    turn: row.turn ?? null,
    stateVersion: row.state_version ?? 0,
    legacyReadonly: row.legacy_readonly === 1,
    status: row.status,
    needsInput: safeParseJson(row.needs_input_json),
    approvalSummary: safeParseJson(row.approval_summary_json),
    replyText: row.reply_text ?? '',
    cursor: row.cursor ?? null,
    error: safeParseJson(row.error_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  } : null

  const mapIdem = row => row ? {
    userId: row.user_id,
    scope: row.scope,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    status: row.status,
    resourceId: row.resource_id ?? null,
    responseStatus: row.response_status ?? null,
    response: safeParseJson(row.response_json),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  } : null

  const assertOpen = () => {
    if (closed) {
      throw Object.assign(new Error('edge-gateway store is closed'), { code: 'ELOCKLOST' })
    }
  }

  const runExpireOAuthRequests = (nowMs) => {
    db.prepare(`
      UPDATE oauth_requests
      SET status = 'expired', updated_at = ?
      WHERE (status = 'pending' AND expires_at > 0 AND expires_at <= ?)
         OR (status = 'approved' AND (
           (code_hash IS NULL AND expires_at > 0 AND expires_at <= ?)
           OR (code_expires_at IS NOT NULL AND code_expires_at > 0 AND code_expires_at <= ?)
         ))
    `).run(nowMs, nowMs, nowMs, nowMs)
  }

  return {
    dbPath,
    schemaVersion: GATEWAY_SCHEMA_VERSION,
    transaction: inTx,
    isClosed: () => closed,
    close: () => {
      if (closed) return
      closed = true
      db.close()
    },

    createUser({ id, name, rateLimitPerMin = 30, dailyQuota = 200, maxConcurrentRuns = 4 }) {
      assertOpen()
      const now = Date.now()
      stmts.insertUser.run(id, name, 1, rateLimitPerMin, dailyQuota, maxConcurrentRuns, now, now)
      return mapUser(stmts.getUser.get(id))
    },
    saveUser({ id, name, rateLimitPerMin, dailyQuota, maxConcurrentRuns }) {
      assertOpen()
      const existing = stmts.getUser.get(id)
      const now = Date.now()
      if (!existing) {
        const cleanName = typeof name === 'string' && name.trim() !== '' ? name.trim() : id
        const rate = Number.isInteger(rateLimitPerMin) && rateLimitPerMin >= 0 ? rateLimitPerMin : 30
        const daily = Number.isInteger(dailyQuota) && dailyQuota >= 0 ? dailyQuota : 200
        const conc = Number.isInteger(maxConcurrentRuns) && maxConcurrentRuns >= 0 ? maxConcurrentRuns : 4
        stmts.insertUser.run(id, cleanName, 1, rate, daily, conc, now, now)
      } else {
        const cleanName = typeof name === 'string' && name.trim() !== '' ? name.trim() : existing.name
        const rate = Number.isInteger(rateLimitPerMin) && rateLimitPerMin >= 0 ? rateLimitPerMin : existing.rate_limit_per_min
        const daily = Number.isInteger(dailyQuota) && dailyQuota >= 0 ? dailyQuota : existing.daily_quota
        const conc = Number.isInteger(maxConcurrentRuns) && maxConcurrentRuns >= 0 ? maxConcurrentRuns : existing.max_concurrent_runs
        stmts.updateUser.run(cleanName, rate, daily, conc, now, id)
      }
      return mapUser(stmts.getUser.get(id))
    },
    getUser: id => { assertOpen(); return mapUser(stmts.getUser.get(id)) },
    listUsers: () => { assertOpen(); return stmts.listUsers.all().map(mapUser) },
    setUserEnabled(id, enabled) {
      assertOpen()
      return stmts.setUserEnabled.run(enabled ? 1 : 0, Date.now(), id).changes > 0
    },
    updateUserQuotas(id, { rateLimitPerMin, dailyQuota, maxConcurrentRuns } = {}) {
      assertOpen()
      const current = stmts.getUser.get(id)
      if (!current) return null
      const nextRate = Number.isInteger(rateLimitPerMin) && rateLimitPerMin >= 0 ? rateLimitPerMin : current.rate_limit_per_min
      const nextDaily = Number.isInteger(dailyQuota) && dailyQuota >= 0 ? dailyQuota : current.daily_quota
      const nextConcurrent = Number.isInteger(maxConcurrentRuns) && maxConcurrentRuns >= 0 ? maxConcurrentRuns : current.max_concurrent_runs
      stmts.updateUser.run(current.name, nextRate, nextDaily, nextConcurrent, Date.now(), id)
      return mapUser(stmts.getUser.get(id))
    },

    createToken({ id, userId, label = '', tokenHash, tokenPrefix }) {
      assertOpen()
      const now = Date.now()
      stmts.insertToken.run(id, userId, label, tokenHash, tokenPrefix, now)
      return { id, userId, label, tokenPrefix, revokedAt: null, lastUsedAt: null, createdAt: now }
    },
    getTokenById: tokenId => { assertOpen(); return mapToken(stmts.getTokenById.get(tokenId)) },
    getTokenByHash: hash => {
      assertOpen()
      const row = stmts.getTokenByHash.get(hash)
      return row ? {
        id: row.id,
        userId: row.user_id,
        label: row.label,
        tokenHash: row.token_hash,
        tokenPrefix: row.token_prefix,
        revokedAt: row.revoked_at ?? null,
        lastUsedAt: row.last_used_at ?? null,
        createdAt: row.created_at,
      } : null
    },
    listTokens: (userId) => {
      assertOpen()
      return (userId ? stmts.listTokensByUser.all(userId) : stmts.listTokens.all()).map(mapToken)
    },
    revokeToken: tokenId => { assertOpen(); return stmts.revokeToken.run(Date.now(), tokenId).changes > 0 },
    touchToken: tokenId => { assertOpen(); return stmts.touchToken.run(Date.now(), tokenId) },

    grantBot({ userId, botId }) {
      assertOpen()
      const user = stmts.getUser.get(userId)
      if (!user || user.enabled !== 1) return false
      stmts.insertGrantIfAbsent.run(userId, botId, Date.now())
      return true
    },
    revokeGrant: (userId, botId) => { assertOpen(); return stmts.deleteGrant.run(userId, botId).changes > 0 },
    revokeGrantsByBot: (botId) => { assertOpen(); return stmts.deleteGrantsByBot.run(botId).changes },
    hasGrant: (userId, botId) => { assertOpen(); return Boolean(stmts.getGrant.get(userId, botId)) },
    listGrantedBotIds: userId => { assertOpen(); return stmts.listGrantsByUser.all(userId).map(row => row.bot_id) },
    listAllGrants: ({ userId, botId } = {}) => {
      assertOpen()
      let rows
      if (userId && botId) {
        const g = stmts.getGrant.get(userId, botId)
        rows = g ? [g] : []
      } else if (userId) {
        rows = stmts.listGrantsByUser.all(userId)
      } else if (botId) {
        rows = stmts.listGrantsByBot.all(botId)
      } else {
        rows = stmts.listAllGrants.all()
      }
      return rows.map(row => ({
        userId: row.user_id,
        botId: row.bot_id,
        createdAt: row.created_at,
      }))
    },

    createThread({ threadId, userId, botId, threadKey = 'default', sessionId = null, sessionEpoch = 0, title = '', lastSeq = null }) {
      assertOpen()
      const now = Date.now()
      stmts.insertThread.run(
        threadId,
        userId,
        botId,
        threadKey,
        sessionId,
        Number.isInteger(sessionEpoch) ? sessionEpoch : 0,
        `ext:${threadId}`,
        title,
        Number.isInteger(lastSeq) ? lastSeq : null,
        now,
        now,
      )
      return mapThread(stmts.getThreadById.get(threadId))
    },
    getThread: threadId => { assertOpen(); return mapThread(stmts.getThreadById.get(threadId)) },
    getActiveThread: (userId, botId, threadKey = 'default') => {
      assertOpen()
      return mapThread(stmts.getActiveThread.get(userId, botId, threadKey))
    },
    updateThread(threadId, { sessionId = null, sessionEpoch = null, title = null, lastSeq = null } = {}) {
      assertOpen()
      stmts.updateThread.run(
        sessionId ?? null,
        Number.isInteger(sessionEpoch) ? sessionEpoch : null,
        Number.isInteger(sessionEpoch) ? sessionEpoch : null,
        typeof title === 'string' ? title : null,
        typeof title === 'string' ? title : null,
        Number.isInteger(lastSeq) ? lastSeq : null,
        Date.now(),
        threadId,
      )
      return mapThread(stmts.getThreadById.get(threadId))
    },
    archiveThread: threadId => {
      assertOpen()
      const now = Date.now()
      return stmts.archiveThread.run(now, now, threadId).changes > 0
    },
    archiveThreadsByBot: botId => {
      assertOpen()
      const now = Date.now()
      return stmts.archiveThreadsByBot.run(now, now, botId).changes
    },
    listThreads({ userId, botId, includeArchived = false } = {}) {
      assertOpen()
      const clauses = []
      const params = []
      if (!includeArchived) clauses.push('archived_at IS NULL')
      if (userId) { clauses.push('user_id = ?'); params.push(userId) }
      if (botId) { clauses.push('bot_id = ?'); params.push(botId) }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
      const rows = db.prepare(`SELECT * FROM threads ${where} ORDER BY updated_at DESC, thread_id ASC`).all(...params)
      return rows.map(mapThread)
    },

    getIdempotencyKey(userId, scope, idempotencyKey, nowMs = Date.now()) {
      assertOpen()
      const row = stmts.getIdempotencyKey.get(userId, scope, idempotencyKey)
      if (!row) return null
      if (row.expires_at <= nowMs) {
        stmts.deleteIdempotencyKey.run(userId, scope, idempotencyKey)
        return null
      }
      return mapIdem(row)
    },
    reserveAnswerIdempotency({ userId, scope = 'answer_input', idempotencyKey, payloadHash, resourceId, expiresAt, nowMs = Date.now() }) {
      assertOpen()
      return inTx(() => {
        const existing = stmts.getIdempotencyKey.get(userId, scope, idempotencyKey)
        if (existing) {
          if (existing.expires_at <= nowMs) {
            stmts.deleteIdempotencyKey.run(userId, scope, idempotencyKey)
          } else if (existing.payload_hash !== payloadHash) {
            return { conflict: true, record: mapIdem(existing) }
          } else {
            return { replayed: true, record: mapIdem(existing) }
          }
        }
        stmts.insertIdempotencyKey.run(userId, scope, idempotencyKey, payloadHash, resourceId ?? null, nowMs, expiresAt)
        return { created: true, record: mapIdem(stmts.getIdempotencyKey.get(userId, scope, idempotencyKey)) }
      })
    },
    settleIdempotencyKey({ userId, scope, idempotencyKey, resourceId = null, responseStatus, response }) {
      assertOpen()
      return stmts.settleIdempotencyKey.run(
        resourceId,
        responseStatus,
        response !== undefined ? JSON.stringify(response) : null,
        userId,
        scope,
        idempotencyKey,
      ).changes > 0
    },
    settleIdempotencyByResource({ userId, scope, resourceId, responseStatus, response }) {
      assertOpen()
      return stmts.settleIdempotencyByResource.run(
        responseStatus,
        response !== undefined ? JSON.stringify(response) : null,
        userId,
        scope,
        resourceId,
      ).changes > 0
    },
    deleteIdempotencyKey(userId, scope, idempotencyKey) {
      assertOpen()
      return stmts.deleteIdempotencyKey.run(userId, scope, idempotencyKey).changes > 0
    },
    pruneExpiredIdempotency(nowMs = Date.now()) {
      assertOpen()
      return stmts.pruneExpiredIdempotency.run(nowMs).changes
    },

    createRunAtomic({
      userId,
      scope = 'send_message',
      idempotencyKey = null,
      payloadHash = null,
      expiresAt = Date.now() + 24 * 60 * 60 * 1000,
      dailyQuota = 200,
      maxConcurrentRuns = 4,
      nowMs = Date.now(),
      run,
    }) {
      assertOpen()
      if (!run?.threadId || !run?.botId || !run?.rootWorkId || !run?.runId || !run?.requestId) {
        throw new Error('createRunAtomic requires runId, threadId, botId, rootWorkId, and requestId')
      }
      return inTx(() => {
        if (idempotencyKey) {
          const existing = stmts.getIdempotencyKey.get(userId, scope, idempotencyKey)
          if (existing) {
            if (existing.expires_at <= nowMs) {
              stmts.deleteIdempotencyKey.run(userId, scope, idempotencyKey)
            } else if (existing.payload_hash !== payloadHash) {
              return { conflict: true, code: 'edge/idempotency-conflict', message: 'Idempotency key was already used with a different payload.' }
            } else {
              return { replayed: true, record: mapIdem(existing) }
            }
          }
        }
        if (maxConcurrentRuns !== 0) {
          const limit = Number.isInteger(maxConcurrentRuns) && maxConcurrentRuns > 0 ? maxConcurrentRuns : 4
          const activeCount = stmts.countActiveRunsByUser.get(userId)?.cnt ?? 0
          if (activeCount >= limit) {
            return { quotaExceeded: true, code: 'edge/concurrency-limit', message: 'Too many concurrent runs in progress.' }
          }
        }
        if (dailyQuota !== 0) {
          const limit = Number.isInteger(dailyQuota) && dailyQuota > 0 ? dailyQuota : 200
          const dayCount = stmts.countRunsByUserSince.get(userId, nowMs - 24 * 60 * 60 * 1000)?.cnt ?? 0
          if (dayCount >= limit) {
            return { quotaExceeded: true, code: 'edge/daily-quota', message: 'Daily quota exceeded.' }
          }
        }
        const threadActive = stmts.getActiveRunByThread.get(run.threadId)
        if (threadActive) {
          return { threadBusy: true, code: 'edge/thread-busy', message: 'An active run is already in progress on this thread.', activeRunId: threadActive.run_id }
        }
        try {
          stmts.insertRun.run(
            run.runId,
            userId,
            run.botId,
            run.botName ?? '',
            run.threadId,
            run.rootWorkId,
            run.sessionId ?? null,
            Number.isInteger(run.sessionEpoch) ? run.sessionEpoch : null,
            run.requestId,
            Number.isInteger(run.turn) ? run.turn : null,
            Number.isInteger(run.stateVersion) ? run.stateVersion : 0,
            run.status ?? 'queued',
            run.needsInput ? JSON.stringify(run.needsInput) : null,
            run.approvalSummary ? JSON.stringify(run.approvalSummary) : null,
            run.replyText ?? '',
            run.cursor ?? null,
            run.error ? JSON.stringify(run.error) : null,
            nowMs,
            nowMs,
          )
        } catch (err) {
          if (String(err?.message ?? '').includes('idx_runs_thread_active') || String(err?.message ?? '').includes('UNIQUE constraint failed: runs.thread_id')) {
            return { threadBusy: true, code: 'edge/thread-busy', message: 'An active run is already in progress on this thread.' }
          }
          throw err
        }
        if (idempotencyKey) {
          stmts.insertIdempotencyKey.run(userId, scope, idempotencyKey, payloadHash, run.runId, nowMs, expiresAt)
        }
        return { created: true, run: mapRun(stmts.getRunById.get(run.runId)) }
      })
    },

    getRun: runId => { assertOpen(); return mapRun(stmts.getRunById.get(runId)) },
    getRunForUser: (userId, runId) => { assertOpen(); return mapRun(stmts.getRunForUser.get(runId, userId)) },
    getRunByRequestId: requestId => { assertOpen(); return mapRun(stmts.getRunByRequestId.get(requestId)) },
    getRunByRootWorkId: rootWorkId => { assertOpen(); return mapRun(stmts.getRunByRootWorkId.get(rootWorkId)) },
    getActiveRunByThread: threadId => { assertOpen(); return mapRun(stmts.getActiveRunByThread.get(threadId)) },
    getLatestRunByThread: threadId => { assertOpen(); return mapRun(stmts.getLatestRunByThread.get(threadId)) },
    listActiveRunsByBot: botId => { assertOpen(); return stmts.listActiveRunsByBot.all(botId).map(mapRun) },
    listNonTerminalRuns: () => { assertOpen(); return stmts.listNonTerminalRuns.all().map(mapRun) },
    countActiveRunsByUser: userId => { assertOpen(); return stmts.countActiveRunsByUser.get(userId)?.cnt ?? 0 },
    countRunsByUserSince: (userId, sinceMs) => { assertOpen(); return stmts.countRunsByUserSince.get(userId, sinceMs)?.cnt ?? 0 },
    listRuns({ userId, botId, activeOnly = false } = {}) {
      assertOpen()
      const clauses = [NON_LEGACY_RUN_FILTER]
      const params = []
      if (userId) { clauses.push('user_id = ?'); params.push(userId) }
      if (botId) { clauses.push('bot_id = ?'); params.push(botId) }
      if (activeOnly) clauses.push(`status IN (${ACTIVE_STATUS_SQL})`)
      const rows = db.prepare(`SELECT * FROM runs WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, rowid DESC`).all(...params)
      return rows.map(mapRun)
    },

    updateRun(runId, patch = {}, { onlyIfNewerVersion = false } = {}) {
      assertOpen()
      return inTx(() => {
        const current = stmts.getRunById.get(runId)
        if (!current) return null
        const currentVersion = Number.isInteger(current.state_version) ? current.state_version : 0
        const hasNextVersion = Number.isInteger(patch.stateVersion)
        if (onlyIfNewerVersion && hasNextVersion && patch.stateVersion < currentVersion) {
          return { run: mapRun(current), applied: false, stale: true }
        }
        const nextVersion = hasNextVersion ? Math.max(currentVersion, patch.stateVersion) : currentVersion
        const nextStatus = patch.status ?? current.status
        const nextSessionId = patch.sessionId !== undefined ? patch.sessionId : current.session_id
        const nextSessionEpoch = patch.sessionEpoch !== undefined ? patch.sessionEpoch : current.session_epoch
        const nextTurn = patch.turn !== undefined ? patch.turn : current.turn
        const nextNeedsInput = patch.needsInput !== undefined
          ? (patch.needsInput ? JSON.stringify(patch.needsInput) : null)
          : current.needs_input_json
        const nextApproval = patch.approvalSummary !== undefined
          ? (patch.approvalSummary ? JSON.stringify(patch.approvalSummary) : null)
          : current.approval_summary_json
        const nextReply = patch.replyText !== undefined ? patch.replyText : current.reply_text
        const nextCursor = patch.cursor !== undefined ? patch.cursor : current.cursor
        const nextError = patch.error !== undefined
          ? (patch.error ? JSON.stringify(patch.error) : null)
          : current.error_json
        stmts.updateRun.run(
          nextSessionId ?? null,
          Number.isInteger(nextSessionEpoch) ? nextSessionEpoch : null,
          Number.isInteger(nextTurn) ? nextTurn : null,
          nextVersion,
          nextStatus,
          nextNeedsInput,
          nextApproval,
          nextReply,
          nextCursor ?? null,
          nextError,
          Date.now(),
          runId,
        )
        const updated = mapRun(stmts.getRunById.get(runId))
        return onlyIfNewerVersion ? { run: updated, applied: true, stale: false } : updated
      })
    },

    recordAudit({ userId = null, tokenId = null, ip = null, method, path, status, durationMs }) {
      assertOpen()
      stmts.insertAudit.run(Date.now(), userId, tokenId, ip, method, path, status, Math.max(0, Math.round(durationMs)))
      auditCounter += 1
      if (auditCounter >= AUDIT_PRUNE_CHECK_EVERY) {
        auditCounter = 0
        stmts.pruneAudit.run(MAX_AUDIT_ROWS)
      }
    },

    createOAuthClient({ clientId, clientName = 'MCP Client', redirectUris, clientIp = null, nowMs = Date.now() }) {
      assertOpen()
      return inTx(() => {
        const count = db.prepare('SELECT COUNT(*) AS cnt FROM oauth_clients').get().cnt
        if (count >= 500) {
          const cutoff = nowMs - 30 * 24 * 60 * 60_000
          db.prepare('DELETE FROM oauth_clients WHERE COALESCE(last_used_at, created_at) < ? AND client_id NOT IN (SELECT DISTINCT client_id FROM oauth_requests WHERE status IN (\'pending\', \'approved\'))').run(cutoff)
        }
        db.prepare(`
          INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, client_ip, created_at, last_used_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(clientId, clientName, JSON.stringify(redirectUris), clientIp, nowMs, nowMs)
        const row = db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').get(clientId)
        return {
          clientId: row.client_id,
          clientName: row.client_name,
          redirectUris: JSON.parse(row.redirect_uris_json),
          clientIp: row.client_ip,
          createdAt: row.created_at,
          lastUsedAt: row.last_used_at,
        }
      })
    },

    getOAuthClient(clientId) {
      assertOpen()
      const row = db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').get(clientId)
      if (!row) return null
      let redirectUris = []
      try { redirectUris = JSON.parse(row.redirect_uris_json) } catch { redirectUris = [] }
      return {
        clientId: row.client_id,
        clientName: row.client_name,
        redirectUris: Array.isArray(redirectUris) ? redirectUris : [],
        clientIp: row.client_ip,
        createdAt: row.created_at,
        lastUsedAt: row.last_used_at,
      }
    },

    touchOAuthClient(clientId, nowMs = Date.now()) {
      assertOpen()
      db.prepare('UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?').run(nowMs, clientId)
    },

    expireOAuthRequests(nowMs = Date.now()) {
      assertOpen()
      runExpireOAuthRequests(nowMs)
    },

    clearPendingOAuthExpiry(nowMs = Date.now()) {
      assertOpen()
      return db.prepare(`
        UPDATE oauth_requests
        SET expires_at = 0, updated_at = ?
        WHERE expires_at > 0
          AND (status = 'pending' OR (status = 'approved' AND code_hash IS NULL))
      `).run(nowMs).changes
    },

    countPendingOAuthRequests(nowMs = Date.now()) {
      assertOpen()
      return db.prepare(`SELECT COUNT(*) AS cnt FROM oauth_requests WHERE status = 'pending' AND (expires_at <= 0 OR expires_at > ?)`).get(nowMs).cnt
    },

    createOAuthRequest({
      requestId,
      clientId,
      clientName = '',
      redirectUri,
      state = null,
      codeChallenge,
      flowType = 'oauth_code',
      pendingPinSalt = null,
      pendingPinHash = null,
      scope = 'mcp:tools',
      resource = null,
      applicantName,
      note = '',
      clientIp = null,
      pollSecretHash,
      nowMs = Date.now(),
      expiresAt = null,
    }) {
      assertOpen()
      const storedExpiresAt = Number.isFinite(expiresAt) && expiresAt > 0 ? Math.trunc(expiresAt) : 0
      const resolvedFlow = flowType === 'device' ? 'device' : 'oauth_code'
      const resolvedClientId = clientId || (resolvedFlow === 'device' ? 'dko_device_builtin' : '')
      const resolvedRedirect = redirectUri || (resolvedFlow === 'device' ? 'shortcuts://device' : '')
      const resolvedChallenge = codeChallenge || (resolvedFlow === 'device' ? 'device' : '')
      return inTx(() => {
        if (resolvedFlow === 'device' && resolvedClientId === 'dko_device_builtin') {
          db.prepare(`
            INSERT OR IGNORE INTO oauth_clients (client_id, client_name, redirect_uris_json, client_ip, created_at)
            VALUES ('dko_device_builtin', 'Shortcut / Device', '["shortcuts://device"]', NULL, ?)
          `).run(nowMs)
        }
        db.prepare(`
          INSERT INTO oauth_requests (
            request_id, client_id, client_name, redirect_uri, state, code_challenge,
            flow_type, pending_pin_salt, pending_pin_hash,
            scope, resource, applicant_name, note, client_ip, poll_secret_hash,
            status, created_at, updated_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
        `).run(
          requestId, resolvedClientId, clientName, resolvedRedirect, state ?? null, resolvedChallenge,
          resolvedFlow, pendingPinSalt ?? null, pendingPinHash ?? null,
          scope, resource ?? null, applicantName, note, clientIp, pollSecretHash,
          nowMs, nowMs, storedExpiresAt,
        )
        return sanitizeOAuthRequest(db.prepare('SELECT * FROM oauth_requests WHERE request_id = ?').get(requestId))
      })
    },

    getOAuthRequest(requestId, nowMs = Date.now()) {
      assertOpen()
      const row = db.prepare('SELECT * FROM oauth_requests WHERE request_id = ?').get(requestId)
      if (!row) return null
      if (row.status === 'pending' && row.expires_at > 0 && row.expires_at <= nowMs) {
        db.prepare(`UPDATE oauth_requests SET status = 'expired', updated_at = ? WHERE request_id = ? AND status = 'pending'`).run(nowMs, requestId)
        return sanitizeOAuthRequest(db.prepare('SELECT * FROM oauth_requests WHERE request_id = ?').get(requestId))
      }
      return sanitizeOAuthRequest(row)
    },

    listOAuthRequests({ limit = 50, nowMs = Date.now() } = {}) {
      assertOpen()
      const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50
      const rows = inTx(() => {
        runExpireOAuthRequests(nowMs)
        return db.prepare(`
          SELECT * FROM oauth_requests
          ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC
          LIMIT ?
        `).all(safeLimit)
      })
      return rows.map(sanitizeOAuthRequest)
    },

    approveOAuthRequest({ requestId, userId, botIds, nowMs = Date.now(), approvalGraceMs = 5 * 60_000 }) {
      assertOpen()
      return inTx(() => {
        const row = db.prepare('SELECT * FROM oauth_requests WHERE request_id = ?').get(requestId)
        if (!row) return { ok: false, status: 404, code: 'edge/not-found', message: 'Access request not found.' }
        if (row.status === 'pending' && row.expires_at > 0 && row.expires_at <= nowMs) {
          db.prepare(`UPDATE oauth_requests SET status = 'expired', updated_at = ? WHERE request_id = ?`).run(nowMs, requestId)
          return { ok: false, status: 409, code: 'edge/request-expired', message: 'Access request has expired.' }
        }
        if (row.status !== 'pending') {
          return { ok: false, status: 409, code: 'edge/request-not-pending', message: `Access request is already ${row.status}.` }
        }
        if (row.pending_pin_salt && row.pending_pin_hash) {
          db.prepare('UPDATE users SET pin_salt = ?, pin_hash = ?, updated_at = ? WHERE id = ?')
            .run(row.pending_pin_salt, row.pending_pin_hash, nowMs, userId)
        }
        const nextExpires = row.expires_at > 0
          ? Math.max(row.expires_at, nowMs + (Number.isFinite(approvalGraceMs) && approvalGraceMs > 0 ? approvalGraceMs : 0))
          : 0
        db.prepare(`
          UPDATE oauth_requests
          SET status = 'approved', approved_user_id = ?, approved_bot_ids_json = ?,
              pending_pin_salt = NULL, pending_pin_hash = NULL, updated_at = ?, expires_at = ?
          WHERE request_id = ?
        `).run(userId, JSON.stringify(botIds), nowMs, nextExpires, requestId)
        return { ok: true, request: sanitizeOAuthRequest(db.prepare('SELECT * FROM oauth_requests WHERE request_id = ?').get(requestId)) }
      })
    },

    denyOAuthRequest({ requestId, reason = '', nowMs = Date.now() }) {
      assertOpen()
      return inTx(() => {
        const row = db.prepare('SELECT * FROM oauth_requests WHERE request_id = ?').get(requestId)
        if (!row) return { ok: false, status: 404, code: 'edge/not-found', message: 'Access request not found.' }
        if (row.status === 'pending' && row.expires_at > 0 && row.expires_at <= nowMs) {
          db.prepare(`UPDATE oauth_requests SET status = 'expired', updated_at = ? WHERE request_id = ?`).run(nowMs, requestId)
          return { ok: false, status: 409, code: 'edge/request-expired', message: 'Access request has expired.' }
        }
        if (row.status !== 'pending') {
          return { ok: false, status: 409, code: 'edge/request-not-pending', message: `Access request is already ${row.status}.` }
        }
        const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 200) : ''
        db.prepare(`
          UPDATE oauth_requests
          SET status = 'denied', deny_reason = ?, updated_at = ?
          WHERE request_id = ?
        `).run(cleanReason || null, nowMs, requestId)
        return { ok: true, request: sanitizeOAuthRequest(db.prepare('SELECT * FROM oauth_requests WHERE request_id = ?').get(requestId)) }
      })
    },

    issueOAuthCode({ requestId, pollSecretHash, codeHash, codeExpiresAt, nowMs = Date.now() }) {
      assertOpen()
      return inTx(() => {
        const row = db.prepare('SELECT * FROM oauth_requests WHERE request_id = ?').get(requestId)
        if (!row || !safeHexEqual(pollSecretHash, row.poll_secret_hash)) {
          return { ok: false, status: 401, code: 'edge/unauthorized' }
        }
        if ((row.flow_type || 'oauth_code') !== 'oauth_code') {
          return { ok: false, status: 400, error: 'invalid_grant', message: 'Request does not use authorization_code flow.' }
        }
        if ((row.status === 'pending' && row.expires_at > 0 && row.expires_at <= nowMs)
          || (row.status === 'approved' && ((row.code_hash === null && row.expires_at > 0 && row.expires_at <= nowMs) || (row.code_expires_at !== null && row.code_expires_at > 0 && row.code_expires_at <= nowMs)))) {
          db.prepare(`UPDATE oauth_requests SET status = 'expired', updated_at = ? WHERE request_id = ?`).run(nowMs, requestId)
          return { ok: true, status: 'expired' }
        }
        if (row.status === 'pending') {
          return {
            ok: true,
            status: 'pending',
            ...(row.expires_at > 0 ? { expiresIn: Math.max(0, Math.ceil((row.expires_at - nowMs) / 1000)) } : {}),
          }
        }
        if (row.status === 'denied') {
          return { ok: true, status: 'denied', reason: row.deny_reason ?? '' }
        }
        if (row.status === 'expired' || row.status === 'exchanged') {
          return { ok: true, status: row.status }
        }
        if (row.status === 'approved') {
          if (row.code_hash !== null) {
            return { ok: true, status: 'already_issued' }
          }
          db.prepare(`
            UPDATE oauth_requests
            SET code_hash = ?, code_issued_at = ?, code_expires_at = ?, updated_at = ?
            WHERE request_id = ?
          `).run(codeHash, nowMs, codeExpiresAt, nowMs, requestId)
          return { ok: true, status: 'approved', redirectUri: row.redirect_uri, state: row.state ?? null }
        }
        return { ok: true, status: row.status }
      })
    },

    exchangeOAuthCode({ codeHash, clientId, redirectUri, verifyPkceFn, nowMs = Date.now(), issueTokenFn }) {
      assertOpen()
      return inTx(() => {
        const row = db.prepare('SELECT * FROM oauth_requests WHERE code_hash = ?').get(codeHash)
        if (!row) {
          return { ok: false, error: 'invalid_grant', message: 'Invalid authorization code.' }
        }
        if ((row.flow_type || 'oauth_code') !== 'oauth_code') {
          return { ok: false, error: 'invalid_grant', message: 'Request does not use authorization_code flow.' }
        }
        if (row.status === 'exchanged' || row.code_used_at !== null) {
          // RFC 6749 §4.1.2 / OAuth 2.1: revoke previously issued token on authorization code replay.
          if (row.issued_token_id) {
            stmts.revokeToken.run(nowMs, row.issued_token_id)
          }
          return { ok: false, error: 'invalid_grant', message: 'Authorization code already used.' }
        }
        if (row.status !== 'approved') {
          return { ok: false, error: 'invalid_grant', message: 'Authorization code is not active.' }
        }
        if (row.code_expires_at === null || nowMs > row.code_expires_at) {
          db.prepare(`UPDATE oauth_requests SET status = 'expired', updated_at = ? WHERE request_id = ?`).run(nowMs, row.request_id)
          return { ok: false, error: 'invalid_grant', message: 'Authorization code has expired.' }
        }
        if (row.client_id !== clientId || row.redirect_uri !== redirectUri) {
          return { ok: false, error: 'invalid_grant', message: 'Client or redirect_uri mismatch.' }
        }
        if (typeof verifyPkceFn !== 'function' || !verifyPkceFn(row.code_challenge)) {
          return { ok: false, error: 'invalid_grant', message: 'Invalid PKCE code_verifier.' }
        }
        const user = row.approved_user_id ? stmts.getUser.get(row.approved_user_id) : null
        if (!user || !user.enabled) {
          return { ok: false, error: 'invalid_grant', message: 'Approved user account is unavailable.' }
        }
        const rawLabel = row.client_name ? `oauth:${row.client_name}` : 'oauth'
        const issued = issueTokenFn({ userId: user.id, label: rawLabel.slice(0, 100) })
        stmts.insertToken.run(issued.id, user.id, issued.label, issued.tokenHash, issued.tokenPrefix, nowMs)
        db.prepare(`
          UPDATE oauth_requests
          SET status = 'exchanged', code_used_at = ?, issued_token_id = ?, updated_at = ?
          WHERE request_id = ?
        `).run(nowMs, issued.id, nowMs, row.request_id)
        return {
          ok: true,
          accessToken: issued.raw,
          scope: row.scope,
          tokenId: issued.id,
          userId: user.id,
        }
      })
    },
    setUserPin(userId, { pinSalt = null, pinHash = null, nowMs = Date.now() } = {}) {
      assertOpen()
      const res = db.prepare('UPDATE users SET pin_salt = ?, pin_hash = ?, updated_at = ? WHERE id = ?')
        .run(pinSalt ?? null, pinHash ?? null, nowMs, userId)
      return res.changes > 0
    },
    findUserForPinLookup(applicantName) {
      assertOpen()
      const needle = typeof applicantName === 'string' ? applicantName.trim() : ''
      if (!needle) return null
      const row = db.prepare(`
        SELECT * FROM users
        WHERE enabled = 1 AND (LOWER(id) = LOWER(?) OR LOWER(name) = LOWER(?))
        ORDER BY CASE WHEN LOWER(id) = LOWER(?) THEN 0 ELSE 1 END, created_at ASC
        LIMIT 1
      `).get(needle, needle, needle)
      return row ? { user: mapUser(row), pinSalt: row.pin_salt ?? null, pinHash: row.pin_hash ?? null } : null
    },
    claimDeviceToken({ requestId, pollSecretHash, nowMs = Date.now(), issueTokenFn }) {
      assertOpen()
      return inTx(() => {
        const row = db.prepare('SELECT * FROM oauth_requests WHERE request_id = ?').get(requestId)
        if (!row || row.flow_type !== 'device' || !safeHexEqual(pollSecretHash, row.poll_secret_hash)) {
          return { ok: false, status: 401, code: 'edge/unauthorized' }
        }
        if ((row.status === 'pending' || row.status === 'approved') && row.expires_at > 0 && row.expires_at <= nowMs) {
          db.prepare(`UPDATE oauth_requests SET status = 'expired', updated_at = ? WHERE request_id = ?`).run(nowMs, requestId)
          return { ok: true, status: 'expired' }
        }
        if (row.status === 'pending') {
          return {
            ok: true,
            status: 'pending',
            ...(row.expires_at > 0 ? { expiresIn: Math.max(0, Math.ceil((row.expires_at - nowMs) / 1000)) } : {}),
          }
        }
        if (row.status === 'denied') {
          return { ok: true, status: 'denied', reason: row.deny_reason ?? '' }
        }
        if (row.status === 'expired' || row.status === 'exchanged') {
          return { ok: true, status: row.status }
        }
        if (row.status === 'approved') {
          const user = row.approved_user_id ? stmts.getUser.get(row.approved_user_id) : null
          if (!user || user.enabled !== 1) {
            return { ok: false, status: 401, code: 'edge/user-disabled', message: 'Approved user account is unavailable.' }
          }
          const rawLabel = row.client_name ? `device:${row.client_name}` : 'device'
          const issued = issueTokenFn({ userId: user.id, label: rawLabel.slice(0, 100) })
          stmts.insertToken.run(issued.id, user.id, issued.label, issued.tokenHash, issued.tokenPrefix, nowMs)
          db.prepare(`
            UPDATE oauth_requests
            SET status = 'exchanged', code_used_at = ?, issued_token_id = ?, updated_at = ?
            WHERE request_id = ?
          `).run(nowMs, issued.id, nowMs, row.request_id)
          return {
            ok: true,
            status: 'approved',
            userId: user.id,
            scope: row.scope ?? 'mcp:tools',
            accessToken: issued.raw,
          }
        }
        return { ok: true, status: row.status }
      })
    },
    stats() {
      assertOpen()
      const nowMs = Date.now()
      const users = db.prepare('SELECT COUNT(*) AS cnt FROM users WHERE enabled = 1').get().cnt
      const tokens = db.prepare('SELECT COUNT(*) AS cnt FROM tokens WHERE revoked_at IS NULL').get().cnt
      const grants = db.prepare('SELECT COUNT(*) AS cnt FROM bot_grants').get().cnt
      const threads = db.prepare('SELECT COUNT(*) AS cnt FROM threads WHERE archived_at IS NULL').get().cnt
      const activeRuns = db.prepare(`SELECT COUNT(*) AS cnt FROM runs WHERE ${NON_LEGACY_RUN_FILTER} AND status IN (${ACTIVE_STATUS_SQL})`).get().cnt
      const pendingAccessRequests = db.prepare(`SELECT COUNT(*) AS cnt FROM oauth_requests WHERE status = 'pending' AND (expires_at <= 0 OR expires_at > ?)`).get(nowMs).cnt
      return { users, tokens, grants, threads, activeRuns, pendingAccessRequests }
    },
    createUpload({
      uploadId,
      attachmentId,
      userId,
      tokenId = null,
      filename,
      mime = 'application/octet-stream',
      kind = 'file',
      status = 'uploading',
      expectedBytes = null,
      receivedBytes = 0,
      sha256 = null,
      storagePath,
      nowMs = Date.now(),
      expiresAt,
    }) {
      assertOpen()
      db.prepare(`
        INSERT INTO uploads (
          upload_id, attachment_id, user_id, token_id, filename, mime, kind, status,
          expected_bytes, received_bytes, sha256, storage_path, created_at, updated_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        uploadId,
        attachmentId,
        userId,
        tokenId ?? null,
        filename,
        mime,
        kind,
        status,
        Number.isInteger(expectedBytes) && expectedBytes >= 0 ? expectedBytes : null,
        Math.max(0, Math.trunc(receivedBytes || 0)),
        sha256 ?? null,
        storagePath,
        nowMs,
        nowMs,
        expiresAt,
      )
      return this.getUpload(uploadId)
    },
    getUpload(uploadId) {
      assertOpen()
      const row = db.prepare('SELECT * FROM uploads WHERE upload_id = ?').get(uploadId)
      return row ? {
        uploadId: row.upload_id,
        attachmentId: row.attachment_id,
        userId: row.user_id,
        tokenId: row.token_id ?? null,
        filename: row.filename,
        mime: row.mime,
        kind: row.kind,
        status: row.status,
        expectedBytes: row.expected_bytes ?? null,
        receivedBytes: row.received_bytes ?? 0,
        sha256: row.sha256 ?? null,
        storagePath: row.storage_path,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        expiresAt: row.expires_at,
        consumedAt: row.consumed_at ?? null,
        consumedRunId: row.consumed_run_id ?? null,
      } : null
    },
    getUploadByAttachmentId(attachmentId) {
      assertOpen()
      const row = db.prepare('SELECT upload_id FROM uploads WHERE attachment_id = ?').get(attachmentId)
      return row ? this.getUpload(row.upload_id) : null
    },
    updateUploadProgress(uploadId, receivedBytes, nowMs = Date.now()) {
      assertOpen()
      const res = db.prepare(`
        UPDATE uploads
        SET received_bytes = ?, updated_at = ?
        WHERE upload_id = ? AND status = 'uploading'
      `).run(Math.max(0, Math.trunc(receivedBytes)), nowMs, uploadId)
      return res.changes > 0
    },
    completeUpload(uploadId, { receivedBytes, sha256, mime, kind, filename, expiresAt, nowMs = Date.now() }) {
      assertOpen()
      const res = db.prepare(`
        UPDATE uploads
        SET status = 'ready',
            received_bytes = ?,
            sha256 = ?,
            mime = COALESCE(?, mime),
            kind = COALESCE(?, kind),
            filename = COALESCE(?, filename),
            expires_at = COALESCE(?, expires_at),
            updated_at = ?
        WHERE upload_id = ? AND status = 'uploading'
      `).run(
        Math.max(0, Math.trunc(receivedBytes)),
        sha256 ?? null,
        mime ?? null,
        kind ?? null,
        filename ?? null,
        expiresAt ?? null,
        nowMs,
        uploadId,
      )
      return res.changes > 0 ? this.getUpload(uploadId) : null
    },
    consumeUploads(attachmentIds, runId, nowMs = Date.now()) {
      assertOpen()
      if (!Array.isArray(attachmentIds) || attachmentIds.length === 0) return []
      const paths = []
      inTx(() => {
        const getStmt = db.prepare('SELECT upload_id, storage_path FROM uploads WHERE attachment_id = ?')
        const updStmt = db.prepare(`
          UPDATE uploads
          SET status = 'consumed', consumed_at = ?, consumed_run_id = ?, updated_at = ?
          WHERE attachment_id = ? AND status = 'ready'
        `)
        for (const attId of attachmentIds) {
          const row = getStmt.get(attId)
          if (!row) continue
          const res = updStmt.run(nowMs, runId, nowMs, attId)
          if (res.changes > 0 && row.storage_path) paths.push(row.storage_path)
        }
      })
      return paths
    },
    markUploadStatus(uploadId, status, nowMs = Date.now()) {
      assertOpen()
      const res = db.prepare('UPDATE uploads SET status = ?, updated_at = ? WHERE upload_id = ?')
        .run(status, nowMs, uploadId)
      return res.changes > 0
    },
    listExpiredUploads(nowMs = Date.now()) {
      assertOpen()
      return db.prepare(`
        SELECT upload_id AS uploadId, storage_path AS storagePath, status
        FROM uploads
        WHERE (status IN ('uploading', 'ready') AND expires_at <= ?)
           OR status IN ('aborted', 'expired')
      `).all(nowMs)
    },
    sumActiveUploadBytes(userId = null, nowMs = Date.now()) {
      assertOpen()
      if (userId) {
        return Number(db.prepare(`
          SELECT COALESCE(SUM(MAX(received_bytes, COALESCE(expected_bytes, 0))), 0) AS total
          FROM uploads
          WHERE user_id = ? AND status IN ('uploading', 'ready') AND expires_at > ?
        `).get(userId, nowMs)?.total ?? 0)
      }
      return Number(db.prepare(`
        SELECT COALESCE(SUM(MAX(received_bytes, COALESCE(expected_bytes, 0))), 0) AS total
        FROM uploads
        WHERE status IN ('uploading', 'ready') AND expires_at > ?
      `).get(nowMs)?.total ?? 0)
    },
    countInFlightUploads(userId, nowMs = Date.now()) {
      assertOpen()
      return Number(db.prepare(`
        SELECT COUNT(*) AS cnt
        FROM uploads
        WHERE user_id = ? AND status = 'uploading' AND expires_at > ?
      `).get(userId, nowMs)?.cnt ?? 0)
    },
    upsertThreadFile({
      fileId,
      userId,
      threadId,
      botId,
      sourceKey,
      sourceKind,
      sessionId,
      seq = null,
      itemIndex = 0,
      attachmentId = null,
      name,
      mime = 'application/octet-stream',
      size = 0,
      role = 'bot',
      nowMs = Date.now(),
    }) {
      assertOpen()
      db.prepare(`
        INSERT INTO thread_files (
          file_id, user_id, thread_id, bot_id, source_key, source_kind, session_id, seq, item_index,
          attachment_id, name, mime, size, role, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (user_id, thread_id, source_key) DO UPDATE SET
          name = excluded.name,
          mime = excluded.mime,
          size = excluded.size,
          role = excluded.role,
          updated_at = excluded.updated_at
      `).run(
        fileId,
        userId,
        threadId,
        botId,
        sourceKey,
        sourceKind,
        sessionId,
        Number.isInteger(seq) ? seq : null,
        Number.isInteger(itemIndex) ? itemIndex : 0,
        attachmentId ?? null,
        name,
        mime,
        Math.max(0, Math.trunc(size || 0)),
        role,
        nowMs,
        nowMs,
      )
      const row = db.prepare('SELECT * FROM thread_files WHERE user_id = ? AND thread_id = ? AND source_key = ?')
        .get(userId, threadId, sourceKey)
      return row ? {
        fileId: row.file_id,
        userId: row.user_id,
        threadId: row.thread_id,
        botId: row.bot_id,
        sourceKey: row.source_key,
        sourceKind: row.source_kind,
        sessionId: row.session_id,
        seq: row.seq ?? null,
        itemIndex: row.item_index ?? 0,
        attachmentId: row.attachment_id ?? null,
        name: row.name,
        mime: row.mime,
        size: row.size ?? 0,
        role: row.role,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      } : null
    },
    listThreadFiles(userId, threadId) {
      assertOpen()
      return db.prepare(`
        SELECT * FROM thread_files
        WHERE user_id = ? AND thread_id = ?
        ORDER BY created_at ASC, file_id ASC
      `).all(userId, threadId).map(row => ({
        fileId: row.file_id,
        userId: row.user_id,
        threadId: row.thread_id,
        botId: row.bot_id,
        sourceKey: row.source_key,
        sourceKind: row.source_kind,
        sessionId: row.session_id,
        seq: row.seq ?? null,
        itemIndex: row.item_index ?? 0,
        attachmentId: row.attachment_id ?? null,
        name: row.name,
        mime: row.mime,
        size: row.size ?? 0,
        role: row.role,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }))
    },
    getThreadFileForUser(userId, fileId) {
      assertOpen()
      const row = db.prepare('SELECT * FROM thread_files WHERE user_id = ? AND file_id = ?').get(userId, fileId)
      return row ? {
        fileId: row.file_id,
        userId: row.user_id,
        threadId: row.thread_id,
        botId: row.bot_id,
        sourceKey: row.source_key,
        sourceKind: row.source_kind,
        sessionId: row.session_id,
        seq: row.seq ?? null,
        itemIndex: row.item_index ?? 0,
        attachmentId: row.attachment_id ?? null,
        name: row.name,
        mime: row.mime,
        size: row.size ?? 0,
        role: row.role,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      } : null
    },
    createTransferTicket({
      ticketHash,
      userId,
      tokenId = null,
      purpose,
      targetId,
      singleUse = false,
      nowMs = Date.now(),
      expiresAt,
    }) {
      assertOpen()
      db.prepare(`
        INSERT INTO transfer_tickets (
          ticket_hash, user_id, token_id, purpose, target_id, single_use, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(ticketHash, userId, tokenId ?? null, purpose, targetId, singleUse ? 1 : 0, nowMs, expiresAt)
      return { ticketHash, userId, tokenId: tokenId ?? null, purpose, targetId, singleUse: Boolean(singleUse), createdAt: nowMs, expiresAt }
    },
    getTransferTicketByHash(ticketHash) {
      assertOpen()
      const row = db.prepare('SELECT * FROM transfer_tickets WHERE ticket_hash = ?').get(ticketHash)
      return row ? {
        ticketHash: row.ticket_hash,
        userId: row.user_id,
        tokenId: row.token_id ?? null,
        purpose: row.purpose,
        targetId: row.target_id,
        singleUse: row.single_use === 1,
        usedAt: row.used_at ?? null,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
      } : null
    },
    markTransferTicketUsed(ticketHash, nowMs = Date.now()) {
      assertOpen()
      const res = db.prepare('UPDATE transfer_tickets SET used_at = ? WHERE ticket_hash = ? AND used_at IS NULL')
        .run(nowMs, ticketHash)
      return res.changes > 0
    },
    invalidateTransferTicketsForTarget(purpose, targetId, nowMs = Date.now()) {
      assertOpen()
      return db.prepare('UPDATE transfer_tickets SET used_at = ? WHERE purpose = ? AND target_id = ? AND used_at IS NULL')
        .run(nowMs, purpose, targetId).changes
    },
    pruneExpiredTransferTickets(nowMs = Date.now()) {
      assertOpen()
      return db.prepare('DELETE FROM transfer_tickets WHERE expires_at <= ? OR (used_at IS NOT NULL AND used_at <= ?)')
        .run(nowMs, nowMs - 60_000).changes
    },
    inspectMeta() {
      assertOpen()
      const userVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
      const allTables = [...tableNamesOf(db)].sort()
      const legacyRuns = db.prepare('SELECT COUNT(*) AS cnt FROM runs WHERE legacy_readonly = 1').get().cnt
      return { userVersion, tables: allTables, legacyRuns }
    },
  }
}
