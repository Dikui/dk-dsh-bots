import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import {
  assertLoopbackHost,
  clientIpOf,
  createGatewayAuth,
  generateToken,
  hashToken,
  validateMcpOrigin,
  verifyTokenHash,
} from '../src/auth.js'
import {
  ACTIVE_TABLE_NAMES,
  createGatewayStore,
  readGatewayConfig,
  validateAccessPasscode,
  validateHttpsPublicBaseUrl,
  writeGatewayConfig,
} from '../src/store.js'

function withTempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dke-store-'))
  const dbPath = join(dir, 'gateway.sqlite')
  const store = createGatewayStore(dbPath)
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { store, dir, dbPath }
}

test('assertLoopbackHost accepts loopback only and rejects wildcards/public hosts', () => {
  assert.equal(assertLoopbackHost('127.0.0.1'), '127.0.0.1')
  assert.equal(assertLoopbackHost('::1'), '::1')
  assert.equal(assertLoopbackHost('localhost'), 'localhost')
  assert.throws(() => assertLoopbackHost('0.0.0.0'), /non-loopback/)
  assert.throws(() => assertLoopbackHost('203.0.113.10'), /non-loopback/)
})

test('Bearer-only auth rejects query tokens and cookies, honors trustedProxy, lockout, and rate limits', (t) => {
  const { store } = withTempStore(t)
  store.createUser({ id: 'u1', name: 'Alice', rateLimitPerMin: 2, dailyQuota: 5 })
  const tok = generateToken()
  assert.equal(verifyTokenHash(tok.raw, tok.tokenHash), true)
  assert.equal(verifyTokenHash('wrong', tok.tokenHash), false)
  store.createToken({ id: 't1', userId: 'u1', label: 'laptop', tokenHash: tok.tokenHash, tokenPrefix: tok.tokenPrefix })

  let clock = 1_000_000
  const auth = createGatewayAuth(store, { now: () => clock, authFailureLimit: 3, authLockoutMs: 60_000 })

  // Query param secret rejected with 400.
  const qRes = auth.authenticate({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }, new URL('http://127.0.0.1/mcp?token=abc'))
  assert.equal(qRes.ok, false)
  assert.equal(qRes.status, 400)

  // Cookie-only auth strictly rejected with 401.
  const cookieOnly = auth.authenticate(
    { headers: { cookie: 'dke_session=fake_legacy_cookie' }, socket: { remoteAddress: '127.0.0.1' } },
    new URL('http://127.0.0.1/mcp'),
  )
  assert.equal(cookieOnly.ok, false)
  assert.equal(cookieOnly.status, 401)
  assert.equal(cookieOnly.code, 'edge/unauthorized')

  // Valid Bearer succeeds.
  const okRes = auth.authenticate(
    { headers: { authorization: `Bearer ${tok.raw}` }, socket: { remoteAddress: '127.0.0.1' } },
    new URL('http://127.0.0.1/mcp'),
  )
  assert.equal(okRes.ok, true)
  assert.equal(okRes.authType, 'bearer')
  assert.equal(okRes.user.id, 'u1')

  // Rate limit.
  assert.equal(auth.checkRateLimit(okRes.user).ok, true)
  assert.equal(auth.checkRateLimit(okRes.user).ok, true)
  assert.equal(auth.checkRateLimit(okRes.user).status, 429)

  // Lockout ignores spoofed XFF when trustedProxy is false.
  assert.equal(clientIpOf({ headers: { 'x-forwarded-for': '203.0.113.5' }, socket: { remoteAddress: '127.0.0.1' } }), '127.0.0.1')
  assert.equal(clientIpOf({ headers: { 'x-forwarded-for': '203.0.113.5, 10.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } }, { trustedProxy: true }), '203.0.113.5')
  // Non-loopback peer cannot spoof XFF even when trustedProxy is true.
  assert.equal(clientIpOf({ headers: { 'x-forwarded-for': '203.0.113.5' }, socket: { remoteAddress: '198.51.100.2' } }, { trustedProxy: true }), '198.51.100.2')

  const badReq = { headers: { authorization: 'Bearer dke_live_bad' }, socket: { remoteAddress: '198.51.100.9' } }
  assert.equal(auth.authenticate(badReq, new URL('http://127.0.0.1/mcp')).status, 401)
  assert.equal(auth.authenticate(badReq, new URL('http://127.0.0.1/mcp')).status, 401)
  assert.equal(auth.authenticate(badReq, new URL('http://127.0.0.1/mcp')).status, 401)
  assert.equal(auth.authenticate(badReq, new URL('http://127.0.0.1/mcp')).status, 429)

  // trustedProxy isolates lockouts per real client IP.
  const proxyAuth = createGatewayAuth(store, { now: () => clock, authFailureLimit: 2, authLockoutMs: 60_000, trustedProxy: true })
  const badIp1 = { headers: { authorization: 'Bearer dke_live_bad', 'x-forwarded-for': '203.0.113.10' }, socket: { remoteAddress: '127.0.0.1' } }
  const goodIp2 = { headers: { authorization: `Bearer ${tok.raw}`, 'x-forwarded-for': '203.0.113.11' }, socket: { remoteAddress: '127.0.0.1' } }
  assert.equal(proxyAuth.authenticate(badIp1, new URL('http://127.0.0.1/mcp')).status, 401)
  assert.equal(proxyAuth.authenticate(badIp1, new URL('http://127.0.0.1/mcp')).status, 401)
  assert.equal(proxyAuth.authenticate(badIp1, new URL('http://127.0.0.1/mcp')).status, 429)
  assert.equal(proxyAuth.authenticate(goodIp2, new URL('http://127.0.0.1/mcp')).ok, true)

  clock += 70_000
  assert.equal(store.revokeToken('t1'), true)
  const revoked = auth.authenticate(
    { headers: { authorization: `Bearer ${tok.raw}` }, socket: { remoteAddress: '127.0.0.1' } },
    new URL('http://127.0.0.1/mcp'),
  )
  assert.equal(revoked.ok, false)
  assert.equal(revoked.status, 401)
  assert.equal(hashToken(tok.raw), tok.tokenHash)
})

test('validateMcpOrigin allows absent/same-origin/publicBaseUrl and blocks cross-site origins', () => {
  assert.equal(validateMcpOrigin({ headers: { host: '127.0.0.1:17900' } }).ok, true)
  assert.equal(validateMcpOrigin({ headers: { host: '127.0.0.1:17900', origin: 'http://127.0.0.1:17900' } }).ok, true)
  assert.equal(validateMcpOrigin({ headers: { host: '127.0.0.1:17900', origin: 'https://bot.example.com' } }, { publicBaseUrl: 'https://bot.example.com' }).ok, true)
  assert.equal(validateMcpOrigin({ headers: { host: '127.0.0.1:17900', origin: 'https://evil.example.com' } }, { publicBaseUrl: 'https://bot.example.com' }).status, 403)
  assert.equal(validateMcpOrigin({ headers: { host: '127.0.0.1:17900', origin: 'null' } }).status, 403)
})

test('empty DB creates exactly 12 active v5 tables with user_version=5 and config strips legacy keys + validates accessPasscode', (t) => {
  const { store, dir } = withTempStore(t)
  const meta = store.inspectMeta()
  assert.equal(meta.userVersion, 5)
  const nonInternal = meta.tables.filter(n => !n.startsWith('sqlite_'))
  assert.deepEqual(nonInternal, [...ACTIVE_TABLE_NAMES].sort())

  const cfgPath = join(dir, 'config.json')
  writeGatewayConfig(cfgPath, {
    enabled: true,
    port: 17900,
    publicBaseUrl: 'https://bot.example.com/',
    trustedProxy: true,
    accessPasscode: 'AB12CD',
    feishu: { appId: 'cli_old', appSecret: 'legacy_secret' },
    bark: { key: 'old' },
    webhook: { url: 'https://old.example' },
    allowInsecureLoopbackPush: true,
  })
  assert.deepEqual(readGatewayConfig(cfgPath), {
    enabled: true,
    port: 17900,
    publicBaseUrl: 'https://bot.example.com',
    trustedProxy: true,
    accessPasscode: 'AB12CD',
  })
  writeGatewayConfig(cfgPath, { accessPasscode: null })
  assert.equal('accessPasscode' in readGatewayConfig(cfgPath), false)
  assert.equal(validateAccessPasscode('   '), null)
  assert.throws(() => validateAccessPasscode('12'), /4 to 32/)
  assert.throws(() => validateAccessPasscode('a'.repeat(33)), /4 to 32/)
  assert.throws(() => validateHttpsPublicBaseUrl('http://bot.example.com'), /HTTPS/)
  assert.throws(() => validateHttpsPublicBaseUrl('https://user:pass@bot.example.com'), /credentials/)
})

test('real user_version=0 legacy DB migration handles running, duplicate request_id, waiting_human, unknown status, push_targets, and repeated boots', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-legacy-v0-'))
  const dbPath = join(dir, 'gateway.sqlite')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // Build exact baseline v0 legacy schema (user_version = 0, no thread_id, shared column, push_targets/web_sessions/bot_owners).
  const legacyDb = new DatabaseSync(dbPath)
  legacyDb.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      is_admin INTEGER NOT NULL DEFAULT 0,
      feishu_open_id TEXT,
      rate_limit_per_min INTEGER NOT NULL DEFAULT 30,
      daily_quota INTEGER NOT NULL DEFAULT 200,
      max_concurrent_runs INTEGER NOT NULL DEFAULT 4,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      label TEXT NOT NULL DEFAULT '',
      token_hash TEXT NOT NULL UNIQUE,
      token_prefix TEXT NOT NULL,
      revoked_at INTEGER,
      last_used_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE bot_grants (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL,
      shared INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, bot_id)
    );
    CREATE TABLE bot_owners (
      bot_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE runs (
      run_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL,
      bot_name TEXT NOT NULL DEFAULT '',
      idempotency_key TEXT,
      request_id TEXT NOT NULL,
      session_id TEXT,
      turn INTEGER,
      status TEXT NOT NULL,
      reply_text TEXT NOT NULL DEFAULT '',
      cursor TEXT,
      error_json TEXT,
      push_sent_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (user_id, idempotency_key)
    );
    CREATE TABLE push_targets (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      driver TEXT NOT NULL DEFAULT 'bark',
      endpoint_url TEXT NOT NULL,
      privacy_mode TEXT NOT NULL DEFAULT 'preview',
      secret TEXT,
      shortcut_name TEXT NOT NULL DEFAULT '看Bot结果',
      web_base_url TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE web_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_hash TEXT NOT NULL UNIQUE,
      feishu_open_id TEXT,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      last_used_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE audit_logs (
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
  `)
  const tok = generateToken()
  const revTok = generateToken()
  legacyDb.prepare('INSERT INTO users (id, name, enabled, is_admin, rate_limit_per_min, daily_quota, max_concurrent_runs, created_at, updated_at) VALUES (?, ?, 1, 1, 10, 50, 1, 100, 100)').run('alice', 'Alice')
  legacyDb.prepare('INSERT INTO tokens (id, user_id, label, token_hash, token_prefix, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, NULL, 100)').run('t_ok', 'alice', 'ok', tok.tokenHash, tok.tokenPrefix)
  legacyDb.prepare('INSERT INTO tokens (id, user_id, label, token_hash, token_prefix, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, 150, 100)').run('t_rev', 'alice', 'rev', revTok.tokenHash, revTok.tokenPrefix)
  legacyDb.prepare('INSERT INTO bot_grants (user_id, bot_id, shared, created_at) VALUES (?, ?, 1, 100)').run('alice', 'b1')
  legacyDb.prepare('INSERT INTO bot_owners (bot_id, user_id, created_at) VALUES (?, ?, 100)').run('b1', 'alice')
  legacyDb.prepare('INSERT INTO push_targets (user_id, driver, endpoint_url, enabled, updated_at) VALUES (?, ?, ?, 1, 100)').run('alice', 'webhook', 'https://push.invalid/hook')
  legacyDb.prepare('INSERT INTO runs (run_id, user_id, bot_id, bot_name, request_id, status, reply_text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('r_leg_1', 'alice', 'b1', 'Bot1', 'dup-req', 'running', 'old', 100, 100)
  legacyDb.prepare('INSERT INTO runs (run_id, user_id, bot_id, bot_name, request_id, status, reply_text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('r_leg_2', 'alice', 'b1', 'Bot1', 'dup-req', 'waiting_human', 'need human', 101, 101)
  legacyDb.prepare('INSERT INTO runs (run_id, user_id, bot_id, bot_name, request_id, status, reply_text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('r_leg_3', 'alice', 'b1', 'Bot1', 'weird-req', 'custom_legacy_state', 'old3', 102, 102)
  assert.equal(legacyDb.prepare('PRAGMA user_version').get().user_version, 0)
  legacyDb.close()

  // First boot migrates user_version=0 -> 5.
  const store1 = createGatewayStore(dbPath)
  try {
    assert.equal(store1.inspectMeta().userVersion, 5)
    assert.equal(store1.inspectMeta().legacyRuns, 3)

    // Users and tokens preserved losslessly (including revoked_at).
    assert.equal(store1.getUser('alice')?.name, 'Alice')
    assert.equal(store1.getTokenByHash(tok.tokenHash)?.revokedAt, null)
    assert.equal(store1.getTokenByHash(revTok.tokenHash)?.revokedAt, 150)
    assert.equal(store1.hasGrant('alice', 'b1'), true)

    // ALL active queries strictly exclude legacy_readonly = 1 runs!
    assert.equal(store1.getRun('r_leg_1'), null)
    assert.equal(store1.getRunForUser('alice', 'r_leg_2'), null)
    assert.equal(store1.getRunByRequestId('dup-req'), null)
    assert.deepEqual(store1.listActiveRunsByBot('b1'), [])
    assert.deepEqual(store1.listNonTerminalRuns(), [])
    assert.deepEqual(store1.listRuns({ userId: 'alice' }), [])
    assert.equal(store1.countActiveRunsByUser('alice'), 0)
    assert.equal(store1.countRunsByUserSince('alice', 0), 0)
    assert.deepEqual(store1.stats(), { users: 1, tokens: 1, grants: 1, threads: 0, activeRuns: 0, pendingAccessRequests: 0 })

    // Verify raw migrated rows in SQLite.
    const rawCheck = new DatabaseSync(dbPath)
    try {
      const grantCols = rawCheck.prepare('PRAGMA table_info(bot_grants)').all().map(c => c.name)
      assert.equal(grantCols.includes('shared'), false)
      const legacyRows = rawCheck.prepare('SELECT run_id, request_id, thread_id, legacy_readonly, status, error_json FROM runs ORDER BY run_id').all()
      assert.equal(legacyRows.length, 3)
      assert.equal(legacyRows[0].request_id, 'dup-req')
      assert.equal(legacyRows[0].thread_id, null)
      assert.equal(legacyRows[0].legacy_readonly, 1)
      assert.equal(legacyRows[0].status, 'running')
      assert.equal(legacyRows[1].request_id, 'dup-req__dup_r_leg_2')
      assert.equal(legacyRows[1].status, 'waiting_human')
      assert.equal(legacyRows[2].status, 'failed')
      assert.equal(JSON.parse(legacyRows[2].error_json).legacyOriginalStatus, 'custom_legacy_state')
      assert.deepEqual(rawCheck.prepare('PRAGMA foreign_key_check').all(), [])
      // Legacy tables kept read-only untouched.
      assert.equal(rawCheck.prepare('SELECT COUNT(*) AS c FROM push_targets').get().c, 1)
    } finally {
      rawCheck.close()
    }
  } finally {
    store1.close()
  }

  // Repeated boot on v5 DB is an idempotent no-op.
  const store2 = createGatewayStore(dbPath)
  try {
    assert.equal(store2.inspectMeta().userVersion, 5)
    assert.equal(store2.inspectMeta().legacyRuns, 3)
  } finally {
    store2.close()
  }

  // Simulated v2 DB upgrades cleanly to v5 preserving users/tokens/grants.
  const v2Db = new DatabaseSync(dbPath)
  v2Db.exec('DROP TABLE oauth_requests; DROP TABLE oauth_clients; DROP TABLE uploads; DROP TABLE thread_files; DROP TABLE transfer_tickets; PRAGMA user_version = 2;')
  v2Db.close()
  const storeV5 = createGatewayStore(dbPath)
  try {
    assert.equal(storeV5.inspectMeta().userVersion, 5)
    assert.equal(storeV5.getUser('alice')?.name, 'Alice')
    assert.equal(storeV5.hasGrant('alice', 'b1'), true)
    assert.deepEqual(storeV5.listOAuthRequests(), [])
  } finally {
    storeV5.close()
  }

  // Simulated v3 DB (missing pin_* / flow_type columns) upgrades cleanly to v5.
  const v3Db = new DatabaseSync(dbPath)
  v3Db.exec(`
    DROP TABLE oauth_requests;
    CREATE TABLE oauth_requests (
      request_id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
      client_name TEXT NOT NULL DEFAULT '',
      redirect_uri TEXT NOT NULL,
      state TEXT,
      code_challenge TEXT NOT NULL,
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
    PRAGMA user_version = 3;
  `)
  v3Db.close()
  const storeFromV3 = createGatewayStore(dbPath)
  try {
    assert.equal(storeFromV3.inspectMeta().userVersion, 5)
    assert.equal(storeFromV3.getUser('alice')?.hasPin, false)
  } finally {
    storeFromV3.close()
  }

  // Future user_version > 5 fails closed.
  const futureDb = new DatabaseSync(dbPath)
  futureDb.exec('PRAGMA user_version = 6')
  futureDb.close()
  assert.throws(() => createGatewayStore(dbPath), /Unsupported gateway\.sqlite schema user_version=6/)
})
