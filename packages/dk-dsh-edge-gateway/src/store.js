// Independent SQLite storage and config.json helpers for the built-in edge gateway
// using Node 24's `node:sqlite`. Decoupled from `coordination.sqlite`.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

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

export function readGatewayConfig(configPath = defaultGatewayConfigPath()) {
  if (!existsSync(configPath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function writeGatewayConfig(configPath = defaultGatewayConfigPath(), patch = {}) {
  const dir = dirname(configPath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const next = { ...readGatewayConfig(configPath), ...patch }
  writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  try { chmodSync(configPath, 0o600) } catch { /* ignore on non-POSIX */ }
  return next
}

export function createGatewayStore(dbPath) {
  const dir = dirname(dbPath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(dbPath)
  try { chmodSync(dbPath, 0o600) } catch { /* ignore on non-POSIX */ }

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      is_admin INTEGER NOT NULL DEFAULT 0,
      rate_limit_per_min INTEGER NOT NULL DEFAULT 30,
      daily_quota INTEGER NOT NULL DEFAULT 200,
      max_concurrent_runs INTEGER NOT NULL DEFAULT 4,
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
    CREATE INDEX IF NOT EXISTS idx_tokens_user ON tokens(user_id);

    CREATE TABLE IF NOT EXISTS bot_grants (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL,
      shared INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, bot_id)
    );
    CREATE INDEX IF NOT EXISTS idx_bot_grants_bot ON bot_grants(bot_id);

    CREATE TABLE IF NOT EXISTS bot_owners (
      bot_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bot_owners_user ON bot_owners(user_id);

    CREATE TABLE IF NOT EXISTS runs (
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
    CREATE INDEX IF NOT EXISTS idx_runs_user_created ON runs(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_runs_bot_status ON runs(bot_id, status);
    CREATE INDEX IF NOT EXISTS idx_runs_request ON runs(request_id);

    CREATE TABLE IF NOT EXISTS push_targets (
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

    CREATE TABLE IF NOT EXISTS web_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_hash TEXT NOT NULL UNIQUE,
      feishu_open_id TEXT,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      last_used_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_web_sessions_user ON web_sessions(user_id);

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
  `)

  // Schema upgrade for pre-existing databases created before web_base_url was added.
  try {
    db.exec('ALTER TABLE push_targets ADD COLUMN web_base_url TEXT')
  } catch { /* column already exists */ }
  // Schema upgrade for pre-existing databases created before users.feishu_open_id was added.
  try {
    db.exec('ALTER TABLE users ADD COLUMN feishu_open_id TEXT')
  } catch { /* column already exists */ }
  // Schema upgrade for pre-existing databases created before users.is_admin was added.
  try {
    db.exec('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0')
  } catch { /* column already exists */ }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_feishu_open_id ON users(feishu_open_id) WHERE feishu_open_id IS NOT NULL')

  const stmts = {
    insertUser: db.prepare(`
      INSERT INTO users (id, name, enabled, is_admin, rate_limit_per_min, daily_quota, max_concurrent_runs, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    insertFeishuUser: db.prepare(`
      INSERT INTO users (id, name, enabled, feishu_open_id, rate_limit_per_min, daily_quota, max_concurrent_runs, created_at, updated_at)
      VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)
    `),
    updateUserName: db.prepare('UPDATE users SET name = ?, updated_at = ? WHERE id = ?'),
    updateUserQuotas: db.prepare('UPDATE users SET rate_limit_per_min = ?, daily_quota = ?, max_concurrent_runs = ?, updated_at = ? WHERE id = ?'),
    getUser: db.prepare('SELECT * FROM users WHERE id = ?'),
    getUserByFeishuOpenId: db.prepare('SELECT * FROM users WHERE feishu_open_id = ?'),
    getUserByFeishuPushTarget: db.prepare(`
      SELECT u.* FROM users u
      JOIN push_targets p ON p.user_id = u.id
      WHERE p.driver = 'feishu' AND p.endpoint_url = ?
      LIMIT 1
    `),
    setUserFeishuOpenId: db.prepare('UPDATE users SET feishu_open_id = ?, updated_at = ? WHERE id = ?'),
    insertWebSession: db.prepare(`
      INSERT INTO web_sessions (id, user_id, session_hash, feishu_open_id, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
    getWebSessionByHash: db.prepare('SELECT * FROM web_sessions WHERE session_hash = ?'),
    touchWebSession: db.prepare('UPDATE web_sessions SET last_used_at = ? WHERE id = ?'),
    revokeWebSession: db.prepare('UPDATE web_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'),
    revokeWebSessionsByUser: db.prepare('UPDATE web_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL'),
    pruneExpiredWebSessions: db.prepare('DELETE FROM web_sessions WHERE expires_at <= ? OR revoked_at IS NOT NULL'),
    listUsers: db.prepare('SELECT * FROM users ORDER BY created_at ASC, id ASC'),
    setUserEnabled: db.prepare('UPDATE users SET enabled = ?, updated_at = ? WHERE id = ?'),
    getIsAdmin: db.prepare('SELECT is_admin FROM users WHERE id = ?'),
    setUserAdmin: db.prepare('UPDATE users SET is_admin = ?, updated_at = ? WHERE id = ?'),

    insertToken: db.prepare(`
      INSERT INTO tokens (id, user_id, label, token_hash, token_prefix, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
    getTokenByHash: db.prepare('SELECT * FROM tokens WHERE token_hash = ?'),
    listTokens: db.prepare('SELECT id, user_id, label, token_prefix, revoked_at, last_used_at, created_at FROM tokens ORDER BY created_at DESC'),
    listTokensByUser: db.prepare('SELECT id, user_id, label, token_prefix, revoked_at, last_used_at, created_at FROM tokens WHERE user_id = ? ORDER BY created_at DESC'),
    revokeToken: db.prepare('UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'),
    touchToken: db.prepare('UPDATE tokens SET last_used_at = ? WHERE id = ?'),

    upsertGrant: db.prepare(`
      INSERT INTO bot_grants (user_id, bot_id, shared, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (user_id, bot_id) DO UPDATE SET shared = excluded.shared
    `),
    insertGrantIfAbsent: db.prepare(`
      INSERT INTO bot_grants (user_id, bot_id, shared, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (user_id, bot_id) DO NOTHING
    `),
    deleteGrant: db.prepare('DELETE FROM bot_grants WHERE user_id = ? AND bot_id = ?'),
    deleteGrantsForBot: db.prepare('DELETE FROM bot_grants WHERE bot_id = ?'),
    getGrant: db.prepare('SELECT * FROM bot_grants WHERE user_id = ? AND bot_id = ?'),
    listGrantsByUser: db.prepare('SELECT * FROM bot_grants WHERE user_id = ? ORDER BY created_at ASC'),
    listAllGrants: db.prepare('SELECT * FROM bot_grants ORDER BY user_id ASC, bot_id ASC'),
    countGrantsForBot: db.prepare('SELECT COUNT(*) AS cnt, MAX(shared) AS shared_flag FROM bot_grants WHERE bot_id = ?'),
    getBotOwner: db.prepare('SELECT user_id FROM bot_owners WHERE bot_id = ?'),
    insertBotOwnerIfAbsent: db.prepare(`
      INSERT INTO bot_owners (bot_id, user_id, created_at)
      VALUES (?, ?, ?)
      ON CONFLICT (bot_id) DO NOTHING
    `),
    deleteBotOwner: db.prepare('DELETE FROM bot_owners WHERE bot_id = ?'),
    listBotMembers: db.prepare(`
      SELECT u.id, u.name, (g.user_id IS NOT NULL) AS granted
      FROM users u
      LEFT JOIN bot_grants g ON g.user_id = u.id AND g.bot_id = ?
      WHERE u.enabled = 1 OR g.user_id IS NOT NULL
      ORDER BY u.created_at ASC, u.id ASC
    `),

    insertRun: db.prepare(`
      INSERT INTO runs (
        run_id, user_id, bot_id, bot_name, idempotency_key, request_id, session_id,
        turn, status, reply_text, cursor, error_json, push_sent_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getRunById: db.prepare('SELECT * FROM runs WHERE run_id = ?'),
    getRunByIdempotency: db.prepare('SELECT * FROM runs WHERE user_id = ? AND idempotency_key = ?'),
    getRunByRequestId: db.prepare('SELECT * FROM runs WHERE request_id = ?'),
    listActiveRunsByBot: db.prepare(`
      SELECT * FROM runs WHERE bot_id = ? AND status IN ('queued', 'running', 'waiting_human')
      ORDER BY created_at ASC
    `),
    countActiveRunsByUser: db.prepare(`
      SELECT COUNT(*) AS cnt FROM runs WHERE user_id = ? AND status IN ('queued', 'running', 'waiting_human')
    `),
    countRunsByUserSince: db.prepare('SELECT COUNT(*) AS cnt FROM runs WHERE user_id = ? AND created_at >= ?'),
    updateRun: db.prepare(`
      UPDATE runs
      SET session_id = COALESCE(?, session_id),
          turn = COALESCE(?, turn),
          status = ?,
          reply_text = ?,
          cursor = COALESCE(?, cursor),
          error_json = ?,
          updated_at = ?
      WHERE run_id = ?
    `),
    markRunPushSent: db.prepare('UPDATE runs SET push_sent_at = ?, updated_at = ? WHERE run_id = ? AND push_sent_at IS NULL'),

    upsertPushTarget: db.prepare(`
      INSERT INTO push_targets (user_id, driver, endpoint_url, privacy_mode, secret, shortcut_name, web_base_url, enabled, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (user_id) DO UPDATE SET
        driver = excluded.driver,
        endpoint_url = excluded.endpoint_url,
        privacy_mode = excluded.privacy_mode,
        secret = excluded.secret,
        shortcut_name = excluded.shortcut_name,
        web_base_url = excluded.web_base_url,
        enabled = excluded.enabled,
        updated_at = excluded.updated_at
    `),
    getPushTarget: db.prepare('SELECT * FROM push_targets WHERE user_id = ?'),
    deletePushTarget: db.prepare('DELETE FROM push_targets WHERE user_id = ?'),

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

  const mapUser = row => row ? {
    id: row.id,
    name: row.name,
    enabled: row.enabled === 1,
    admin: row.is_admin === 1,
    feishuOpenId: row.feishu_open_id ?? null,
    rateLimitPerMin: row.rate_limit_per_min,
    dailyQuota: row.daily_quota,
    maxConcurrentRuns: row.max_concurrent_runs,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  } : null

  const mapRun = row => row ? {
    runId: row.run_id,
    userId: row.user_id,
    botId: row.bot_id,
    botName: row.bot_name,
    idempotencyKey: row.idempotency_key,
    requestId: row.request_id,
    sessionId: row.session_id,
    turn: row.turn,
    status: row.status,
    replyText: row.reply_text ?? '',
    cursor: row.cursor ?? null,
    error: row.error_json ? JSON.parse(row.error_json) : null,
    pushSentAt: row.push_sent_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  } : null

  const mapPushTarget = row => row ? {
    userId: row.user_id,
    driver: row.driver,
    endpointUrl: row.endpoint_url,
    privacyMode: row.privacy_mode,
    secret: row.secret ?? null,
    shortcutName: row.shortcut_name,
    webBaseUrl: row.web_base_url ?? null,
    enabled: row.enabled === 1,
    updatedAt: row.updated_at,
  } : null

  return {
    dbPath,
    close: () => db.close(),

    createUser({ id, name, admin = false, rateLimitPerMin = 30, dailyQuota = 200, maxConcurrentRuns = 4 }) {
      const now = Date.now()
      stmts.insertUser.run(id, name, 1, admin ? 1 : 0, rateLimitPerMin, dailyQuota, maxConcurrentRuns, now, now)
      return mapUser(stmts.getUser.get(id))
    },
    getUser: id => mapUser(stmts.getUser.get(id)),
    listUsers: () => stmts.listUsers.all().map(mapUser),
    setUserEnabled(id, enabled) {
      const res = stmts.setUserEnabled.run(enabled ? 1 : 0, Date.now(), id)
      return res.changes > 0
    },
    isAdmin(userId) {
      const row = stmts.getIsAdmin.get(userId)
      return Boolean(row && row.is_admin === 1)
    },
    setAdmin(userId, admin) {
      return stmts.setUserAdmin.run(admin ? 1 : 0, Date.now(), userId).changes > 0
    },
    updateUserName(id, name) {
      const cleanName = typeof name === 'string' ? name.trim() : ''
      if (cleanName === '') return false
      return stmts.updateUserName.run(cleanName, Date.now(), id).changes > 0
    },
    updateUserQuotas(id, { rateLimitPerMin, dailyQuota, maxConcurrentRuns } = {}) {
      const current = stmts.getUser.get(id)
      if (!current) return null
      const nextRate = Number.isInteger(rateLimitPerMin) && rateLimitPerMin >= 0 ? rateLimitPerMin : current.rate_limit_per_min
      const nextDaily = Number.isInteger(dailyQuota) && dailyQuota >= 0 ? dailyQuota : current.daily_quota
      const nextConcurrent = Number.isInteger(maxConcurrentRuns) && maxConcurrentRuns >= 0 ? maxConcurrentRuns : current.max_concurrent_runs
      stmts.updateUserQuotas.run(nextRate, nextDaily, nextConcurrent, Date.now(), id)
      return mapUser(stmts.getUser.get(id))
    },
    ensureFeishuUser({
      openId,
      name = '',
      rateLimitPerMin = 0,
      dailyQuota = 0,
      maxConcurrentRuns = 0,
      defaultPushPrivacy = 'minimal',
      webBaseUrl = null,
    } = {}) {
      const cleanOpenId = typeof openId === 'string' ? openId.trim() : ''
      if (cleanOpenId === '') return { user: null, created: false }
      const cleanName = typeof name === 'string' ? name.trim() : ''
      const ensurePushTarget = (targetUserId) => {
        if (stmts.getPushTarget.get(targetUserId)) return
        stmts.upsertPushTarget.run(
          targetUserId,
          'feishu',
          `feishu://open_id/${cleanOpenId}`,
          defaultPushPrivacy === 'preview' ? 'preview' : 'minimal',
          null,
          '看Bot结果',
          webBaseUrl || null,
          1,
          Date.now(),
        )
      }
      const lookupByOpenId = () => {
        const direct = stmts.getUserByFeishuOpenId.get(cleanOpenId)
        if (direct) return mapUser(direct)
        return mapUser(stmts.getUserByFeishuPushTarget.get(`feishu://open_id/${cleanOpenId}`))
      }

      const existing = lookupByOpenId()
      if (existing) {
        if (!existing.enabled) return { user: existing, created: false }
        if (existing.id.startsWith('feishu_') && cleanName && cleanName !== existing.name) {
          stmts.updateUserName.run(cleanName, Date.now(), existing.id)
        }
        return { user: mapUser(stmts.getUser.get(existing.id)), created: false }
      }

      const userId = `feishu_${cleanOpenId}`
      const displayName = cleanName || cleanOpenId.slice(0, 12)
      const byId = mapUser(stmts.getUser.get(userId))
      if (byId) {
        if (!byId.enabled) return { user: byId, created: false }
        const now = Date.now()
        stmts.setUserFeishuOpenId.run(cleanOpenId, now, userId)
        if (cleanName && cleanName !== byId.name) {
          stmts.updateUserName.run(cleanName, now, userId)
        }
        ensurePushTarget(userId)
        return { user: mapUser(stmts.getUser.get(userId)), created: false }
      }

      const now = Date.now()
      try {
        stmts.insertFeishuUser.run(userId, displayName, cleanOpenId, rateLimitPerMin, dailyQuota, maxConcurrentRuns, now, now)
      } catch (err) {
        const raced = lookupByOpenId() ?? mapUser(stmts.getUser.get(userId))
        if (raced) return { user: raced, created: false }
        throw err
      }
      ensurePushTarget(userId)
      return { user: mapUser(stmts.getUser.get(userId)), created: true }
    },
    setUserFeishuOpenId(userId, openId) {
      const value = typeof openId === 'string' && openId.trim() !== '' ? openId.trim() : null
      return stmts.setUserFeishuOpenId.run(value, Date.now(), userId).changes > 0
    },
    getUserByFeishuOpenId(openId) {
      const value = typeof openId === 'string' ? openId.trim() : ''
      if (value === '') return null
      const direct = stmts.getUserByFeishuOpenId.get(value)
      if (direct) return mapUser(direct)
      return mapUser(stmts.getUserByFeishuPushTarget.get(`feishu://open_id/${value}`))
    },

    createWebSession({ id, userId, sessionHash, feishuOpenId = null, expiresAt }) {
      const now = Date.now()
      stmts.insertWebSession.run(id, userId, sessionHash, feishuOpenId, expiresAt, now)
      return { id, userId, feishuOpenId, expiresAt, revokedAt: null, lastUsedAt: null, createdAt: now }
    },
    getWebSessionByHash: sessionHash => {
      const row = stmts.getWebSessionByHash.get(sessionHash)
      return row ? {
        id: row.id,
        userId: row.user_id,
        sessionHash: row.session_hash,
        feishuOpenId: row.feishu_open_id ?? null,
        expiresAt: row.expires_at,
        revokedAt: row.revoked_at ?? null,
        lastUsedAt: row.last_used_at ?? null,
        createdAt: row.created_at,
      } : null
    },
    touchWebSession: sessionId => stmts.touchWebSession.run(Date.now(), sessionId),
    revokeWebSession: sessionId => stmts.revokeWebSession.run(Date.now(), sessionId).changes > 0,
    revokeWebSessionsByUser: userId => stmts.revokeWebSessionsByUser.run(Date.now(), userId).changes,
    pruneExpiredWebSessions: (nowMs = Date.now()) => stmts.pruneExpiredWebSessions.run(nowMs).changes,

    createToken({ id, userId, label = '', tokenHash, tokenPrefix }) {
      const now = Date.now()
      stmts.insertToken.run(id, userId, label, tokenHash, tokenPrefix, now)
      return { id, userId, label, tokenPrefix, revokedAt: null, lastUsedAt: null, createdAt: now }
    },
    getTokenByHash: hash => {
      const row = stmts.getTokenByHash.get(hash)
      return row ? {
        id: row.id,
        userId: row.user_id,
        label: row.label,
        tokenHash: row.token_hash,
        tokenPrefix: row.token_prefix,
        revokedAt: row.revoked_at,
        lastUsedAt: row.last_used_at,
        createdAt: row.created_at,
      } : null
    },
    listTokens: (userId) => (userId ? stmts.listTokensByUser.all(userId) : stmts.listTokens.all()).map(row => ({
      id: row.id,
      userId: row.user_id,
      label: row.label,
      tokenPrefix: row.token_prefix,
      revokedAt: row.revoked_at,
      lastUsedAt: row.last_used_at,
      createdAt: row.created_at,
    })),
    revokeToken: tokenId => stmts.revokeToken.run(Date.now(), tokenId).changes > 0,
    touchToken: tokenId => stmts.touchToken.run(Date.now(), tokenId),

    grantBot({ userId, botId, shared = false }) {
      const user = stmts.getUser.get(userId)
      if (!user || user.enabled !== 1) return false
      stmts.upsertGrant.run(userId, botId, shared ? 1 : 0, Date.now())
      return true
    },
    revokeGrant: (userId, botId) => {
      const owner = stmts.getBotOwner.get(botId)
      if (owner && owner.user_id === userId) return false
      return stmts.deleteGrant.run(userId, botId).changes > 0
    },
    hasGrant: (userId, botId) => Boolean(stmts.getGrant.get(userId, botId)),
    listGrantedBotIds: userId => stmts.listGrantsByUser.all(userId).map(row => row.bot_id),
    listAllGrants: () => stmts.listAllGrants.all().map(row => ({
      userId: row.user_id,
      botId: row.bot_id,
      shared: row.shared === 1,
      createdAt: row.created_at,
    })),
    isBotShared(botId) {
      const row = stmts.countGrantsForBot.get(botId)
      return Boolean(row && (row.shared_flag === 1 || row.cnt > 1))
    },
    ownerOf(botId) {
      const row = stmts.getBotOwner.get(botId)
      return row ? row.user_id : null
    },
    claimBot(userId, botId) {
      if (typeof userId !== 'string' || userId.trim() === '' || typeof botId !== 'string' || botId.trim() === '') return false
      db.exec('BEGIN IMMEDIATE')
      try {
        const user = stmts.getUser.get(userId)
        if (!user || user.enabled !== 1) { db.exec('ROLLBACK'); return false }
        const existing = stmts.getBotOwner.get(botId)
        if (existing && existing.user_id !== userId) { db.exec('ROLLBACK'); return false }
        const now = Date.now()
        stmts.insertGrantIfAbsent.run(userId, botId, 0, now)
        stmts.insertBotOwnerIfAbsent.run(botId, userId, now)
        db.exec('COMMIT')
        return true
      } catch (err) {
        try { db.exec('ROLLBACK') } catch { /* ignore rollback failure */ }
        throw err
      }
    },
    clearBot(botId) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const grants = stmts.deleteGrantsForBot.run(botId).changes
        const owner = stmts.deleteBotOwner.run(botId).changes
        db.exec('COMMIT')
        return grants > 0 || owner > 0
      } catch (err) {
        try { db.exec('ROLLBACK') } catch { /* ignore rollback failure */ }
        throw err
      }
    },
    setBotMember(botId, userId, granted) {
      if (granted) {
        const user = stmts.getUser.get(userId)
        if (!user || user.enabled !== 1) return false
        stmts.insertGrantIfAbsent.run(userId, botId, 0, Date.now())
        return true
      }
      const owner = stmts.getBotOwner.get(botId)
      if (owner && owner.user_id === userId) return false
      return stmts.deleteGrant.run(userId, botId).changes > 0
    },
    listBotMembers(botId) {
      const owner = stmts.getBotOwner.get(botId)
      const ownerId = owner ? owner.user_id : null
      return stmts.listBotMembers.all(botId).map(row => ({
        id: row.id,
        name: row.name,
        granted: row.granted === 1,
        owner: row.id === ownerId,
      }))
    },

    createRun(run) {
      const now = Date.now()
      stmts.insertRun.run(
        run.runId,
        run.userId,
        run.botId,
        run.botName ?? '',
        run.idempotencyKey ?? null,
        run.requestId,
        run.sessionId ?? null,
        Number.isInteger(run.turn) ? run.turn : null,
        run.status,
        run.replyText ?? '',
        run.cursor ?? null,
        run.error ? JSON.stringify(run.error) : null,
        run.pushSentAt ?? null,
        now,
        now,
      )
      return mapRun(stmts.getRunById.get(run.runId))
    },
    getRun: runId => mapRun(stmts.getRunById.get(runId)),
    getRunByIdempotency: (userId, key) => mapRun(stmts.getRunByIdempotency.get(userId, key)),
    getRunByRequestId: requestId => mapRun(stmts.getRunByRequestId.get(requestId)),
    listActiveRunsByBot: botId => stmts.listActiveRunsByBot.all(botId).map(mapRun),
    countActiveRunsByUser: userId => stmts.countActiveRunsByUser.get(userId)?.cnt ?? 0,
    countRunsByUserSince: (userId, sinceMs) => stmts.countRunsByUserSince.get(userId, sinceMs)?.cnt ?? 0,
    updateRun(runId, patch) {
      const current = stmts.getRunById.get(runId)
      if (!current) return null
      stmts.updateRun.run(
        patch.sessionId ?? null,
        Number.isInteger(patch.turn) ? patch.turn : null,
        patch.status ?? current.status,
        patch.replyText !== undefined ? patch.replyText : current.reply_text,
        patch.cursor ?? null,
        patch.error !== undefined ? (patch.error ? JSON.stringify(patch.error) : null) : current.error_json,
        Date.now(),
        runId,
      )
      return mapRun(stmts.getRunById.get(runId))
    },
    markRunPushSent: runId => stmts.markRunPushSent.run(Date.now(), Date.now(), runId).changes > 0,

    setPushTarget({
      userId,
      driver = 'bark',
      endpointUrl,
      privacyMode = 'preview',
      secret = null,
      shortcutName = '看Bot结果',
      webBaseUrl = null,
      enabled = true,
    }) {
      stmts.upsertPushTarget.run(
        userId,
        driver,
        endpointUrl,
        privacyMode,
        secret,
        shortcutName,
        webBaseUrl || null,
        enabled ? 1 : 0,
        Date.now(),
      )
      return mapPushTarget(stmts.getPushTarget.get(userId))
    },
    getPushTarget: userId => mapPushTarget(stmts.getPushTarget.get(userId)),
    deletePushTarget: userId => stmts.deletePushTarget.run(userId).changes > 0,

    recordAudit({ userId = null, tokenId = null, ip = null, method, path, status, durationMs }) {
      stmts.insertAudit.run(Date.now(), userId, tokenId, ip, method, path, status, Math.max(0, Math.round(durationMs)))
      auditCounter += 1
      if (auditCounter >= AUDIT_PRUNE_CHECK_EVERY) {
        auditCounter = 0
        stmts.pruneAudit.run(MAX_AUDIT_ROWS)
      }
    },
    stats() {
      const users = db.prepare('SELECT COUNT(*) AS cnt FROM users WHERE enabled = 1').get().cnt
      const tokens = db.prepare('SELECT COUNT(*) AS cnt FROM tokens WHERE revoked_at IS NULL').get().cnt
      const grants = db.prepare('SELECT COUNT(*) AS cnt FROM bot_grants').get().cnt
      const activeRuns = db.prepare("SELECT COUNT(*) AS cnt FROM runs WHERE status IN ('queued', 'running', 'waiting_human')").get().cnt
      const pushTargets = db.prepare('SELECT COUNT(*) AS cnt FROM push_targets WHERE enabled = 1').get().cnt
      const webSessions = db.prepare('SELECT COUNT(*) AS cnt FROM web_sessions WHERE revoked_at IS NULL AND expires_at > ?').get(Date.now()).cnt
      return { users, tokens, grants, activeRuns, pushTargets, webSessions }
    },
  }
}
