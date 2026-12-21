import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import {
  SESSION_COOKIE_NAME,
  assertLoopbackHost,
  createGatewayAuth,
  generateToken,
  generateWebSessionToken,
  hashToken,
  parseCookies,
  verifyTokenHash,
} from '../src/auth.js'
import { createGatewayStore, readGatewayConfig, writeGatewayConfig } from '../src/store.js'

function withTempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dke-store-'))
  const store = createGatewayStore(join(dir, 'gateway.sqlite'))
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { store, dir }
}

test('assertLoopbackHost accepts loopback only and rejects wildcards/public hosts', () => {
  assert.equal(assertLoopbackHost('127.0.0.1'), '127.0.0.1')
  assert.equal(assertLoopbackHost('::1'), '::1')
  assert.equal(assertLoopbackHost('localhost'), 'localhost')
  assert.throws(() => assertLoopbackHost('0.0.0.0'), /non-loopback/)
  assert.throws(() => assertLoopbackHost('203.0.113.10'), /non-loopback/)
})

test('token generation, hashing, query-param rejection, lockout, and rate limits', (t) => {
  const { store } = withTempStore(t)
  store.createUser({ id: 'u1', name: 'Alice', rateLimitPerMin: 2, dailyQuota: 5 })
  const tok = generateToken()
  assert.equal(verifyTokenHash(tok.raw, tok.tokenHash), true)
  assert.equal(verifyTokenHash('wrong', tok.tokenHash), false)
  store.createToken({ id: 't1', userId: 'u1', label: 'iphone', tokenHash: tok.tokenHash, tokenPrefix: tok.tokenPrefix })

  let clock = 1_000_000
  const auth = createGatewayAuth(store, { now: () => clock, authFailureLimit: 3, authLockoutMs: 60_000 })

  const qRes = auth.authenticate({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }, new URL('http://127.0.0.1/v1/sync?token=abc'))
  assert.equal(qRes.ok, false)
  assert.equal(qRes.status, 400)

  const okRes = auth.authenticate(
    { headers: { authorization: `Bearer ${tok.raw}` }, socket: { remoteAddress: '127.0.0.1' } },
    new URL('http://127.0.0.1/v1/sync'),
  )
  assert.equal(okRes.ok, true)
  assert.equal(okRes.user.id, 'u1')

  assert.equal(auth.checkRateLimit(okRes.user).ok, true)
  assert.equal(auth.checkRateLimit(okRes.user).ok, true)
  const limited = auth.checkRateLimit(okRes.user)
  assert.equal(limited.ok, false)
  assert.equal(limited.status, 429)

  const badReq = { headers: { authorization: 'Bearer dke_live_bad' }, socket: { remoteAddress: '198.51.100.9' } }
  assert.equal(auth.authenticate(badReq, new URL('http://127.0.0.1/v1/sync')).status, 401)
  assert.equal(auth.authenticate(badReq, new URL('http://127.0.0.1/v1/sync')).status, 401)
  assert.equal(auth.authenticate(badReq, new URL('http://127.0.0.1/v1/sync')).status, 401)
  assert.equal(auth.authenticate(badReq, new URL('http://127.0.0.1/v1/sync')).status, 429)

  clock += 70_000
  assert.equal(store.revokeToken('t1'), true)
  const revoked = auth.authenticate(
    { headers: { authorization: `Bearer ${tok.raw}` }, socket: { remoteAddress: '127.0.0.1' } },
    new URL('http://127.0.0.1/v1/sync'),
  )
  assert.equal(revoked.ok, false)
  assert.equal(revoked.status, 401)
  assert.equal(hashToken(tok.raw), tok.tokenHash)
})

test('shared bot detection reflects explicit flag or multiple user grants', (t) => {
  const { store } = withTempStore(t)
  store.createUser({ id: 'u1', name: 'Alice' })
  store.createUser({ id: 'u2', name: 'Bob' })
  store.grantBot({ userId: 'u1', botId: 'b-personal' })
  assert.equal(store.isBotShared('b-personal'), false)
  store.grantBot({ userId: 'u2', botId: 'b-personal' })
  assert.equal(store.isBotShared('b-personal'), true)
  store.grantBot({ userId: 'u1', botId: 'b-team', shared: true })
  assert.equal(store.isBotShared('b-team'), true)
})

test('config.json helper and push_targets web_base_url migration work cleanly', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-mig-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const cfgPath = join(dir, 'config.json')
  assert.deepEqual(readGatewayConfig(cfgPath), {})
  writeGatewayConfig(cfgPath, { enabled: true, port: 17900 })
  assert.deepEqual(readGatewayConfig(cfgPath), { enabled: true, port: 17900 })
  writeGatewayConfig(cfgPath, { enabled: false })
  assert.deepEqual(readGatewayConfig(cfgPath), { enabled: false, port: 17900 })

  // Create a legacy push_targets table without web_base_url and confirm migration succeeds.
  const dbPath = join(dir, 'legacy.sqlite')
  const legacyDb = new DatabaseSync(dbPath)
  legacyDb.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      rate_limit_per_min INTEGER NOT NULL DEFAULT 30,
      daily_quota INTEGER NOT NULL DEFAULT 200,
      max_concurrent_runs INTEGER NOT NULL DEFAULT 4,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE push_targets (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      driver TEXT NOT NULL DEFAULT 'bark',
      endpoint_url TEXT NOT NULL,
      privacy_mode TEXT NOT NULL DEFAULT 'preview',
      secret TEXT,
      shortcut_name TEXT NOT NULL DEFAULT '看Bot结果',
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    );
  `)
  legacyDb.close()

  const store = createGatewayStore(dbPath)
  try {
    store.createUser({ id: 'u1', name: 'Alice' })
    const saved = store.setPushTarget({
      userId: 'u1',
      endpointUrl: 'https://push.example.com/dev1',
      webBaseUrl: 'https://bot.example.com',
    })
    assert.equal(saved.webBaseUrl, 'https://bot.example.com')
    assert.equal(store.getPushTarget('u1').webBaseUrl, 'https://bot.example.com')
  } finally {
    store.close()
  }
})

test('Feishu open_id binding, web_sessions lifecycle, and authOnlyFeishu cookie-only enforcement', (t) => {
  const { store } = withTempStore(t)
  store.createUser({ id: 'u1', name: 'Alice' })
  store.createUser({ id: 'u2', name: 'Bob' })
  assert.equal(store.getUserByFeishuOpenId('ou_alice'), null)
  assert.equal(store.setUserFeishuOpenId('u1', 'ou_alice'), true)
  assert.equal(store.getUserByFeishuOpenId('ou_alice')?.id, 'u1')
  assert.equal(store.getUser('u1')?.feishuOpenId, 'ou_alice')

  // Fallback lookup via push_targets when feishu_open_id column is unset
  store.setPushTarget({
    userId: 'u2',
    driver: 'feishu',
    endpointUrl: 'feishu://open_id/ou_bob_push',
    privacyMode: 'minimal',
  })
  assert.equal(store.getUserByFeishuOpenId('ou_bob_push')?.id, 'u2')

  const tok = generateToken()
  store.createToken({ id: 't1', userId: 'u1', label: 'legacy', tokenHash: tok.tokenHash, tokenPrefix: tok.tokenPrefix })

  const sess = generateWebSessionToken()
  const nowMs = 2_000_000
  store.createWebSession({
    id: 'ws_1',
    userId: 'u1',
    sessionHash: sess.tokenHash,
    feishuOpenId: 'ou_alice',
    expiresAt: nowMs + 60_000,
  })
  assert.deepEqual(parseCookies(`foo=bar; ${SESSION_COOKIE_NAME}=${sess.raw}`).get(SESSION_COOKIE_NAME), sess.raw)

  const auth = createGatewayAuth(store, { now: () => nowMs, authOnlyFeishu: true })
  // Bearer token rejected in Feishu-only mode
  const bearerRes = auth.authenticate(
    { headers: { authorization: `Bearer ${tok.raw}` }, socket: { remoteAddress: '127.0.0.1' } },
    new URL('http://127.0.0.1/v1/sync'),
  )
  assert.equal(bearerRes.ok, false)
  assert.equal(bearerRes.status, 401)
  assert.equal(bearerRes.code, 'edge/feishu-auth-required')

  // Valid cookie accepted
  const cookieRes = auth.authenticate(
    { headers: { cookie: `${SESSION_COOKIE_NAME}=${sess.raw}` }, socket: { remoteAddress: '127.0.0.1' } },
    new URL('http://127.0.0.1/v1/sync'),
  )
  assert.equal(cookieRes.ok, true)
  assert.equal(cookieRes.authType, 'cookie')
  assert.equal(cookieRes.user.id, 'u1')

  // Revoke session invalidates cookie immediately
  assert.equal(store.revokeWebSessionsByUser('u1'), 1)
  const revokedRes = auth.authenticate(
    { headers: { cookie: `${SESSION_COOKIE_NAME}=${sess.raw}` }, socket: { remoteAddress: '127.0.0.1' } },
    new URL('http://127.0.0.1/v1/sync'),
  )
  assert.equal(revokedRes.ok, false)
  assert.equal(revokedRes.status, 401)

  // Unbind open_id removes direct binding
  assert.equal(store.setUserFeishuOpenId('u1', null), true)
  assert.equal(store.getUserByFeishuOpenId('ou_alice'), null)
})

test('unlimited (0) rate limit, ensureFeishuUser lifecycle, and updateUserQuotas', (t) => {
  const { store } = withTempStore(t)
  const provisioned = store.ensureFeishuUser({
    openId: 'ou_team_1',
    name: '张三',
    rateLimitPerMin: 0,
    dailyQuota: 0,
    maxConcurrentRuns: 0,
    defaultPushPrivacy: 'minimal',
    webBaseUrl: 'https://bot.example.com',
  })
  assert.equal(provisioned.created, true)
  assert.equal(provisioned.user.id, 'feishu_ou_team_1')
  assert.equal(provisioned.user.name, '张三')
  assert.equal(provisioned.user.feishuOpenId, 'ou_team_1')
  assert.equal(provisioned.user.rateLimitPerMin, 0)
  assert.equal(provisioned.user.dailyQuota, 0)
  assert.equal(provisioned.user.maxConcurrentRuns, 0)

  const pushTarget = store.getPushTarget('feishu_ou_team_1')
  assert.equal(pushTarget.driver, 'feishu')
  assert.equal(pushTarget.endpointUrl, 'feishu://open_id/ou_team_1')
  assert.equal(pushTarget.privacyMode, 'minimal')
  assert.equal(pushTarget.webBaseUrl, 'https://bot.example.com')

  // Unlimited rateLimitPerMin (0) never triggers 429
  const auth = createGatewayAuth(store, { now: () => 1_000_000 })
  for (let i = 0; i < 50; i += 1) {
    assert.equal(auth.checkRateLimit(provisioned.user).ok, true)
  }

  // Subsequent login refreshes display name for auto-provisioned user
  const refreshed = store.ensureFeishuUser({ openId: 'ou_team_1', name: '张三丰' })
  assert.equal(refreshed.created, false)
  assert.equal(refreshed.user.name, '张三丰')

  // updateUserQuotas updates only specified fields and returns null for missing user
  const updated = store.updateUserQuotas('feishu_ou_team_1', { rateLimitPerMin: 20, dailyQuota: 100 })
  assert.equal(updated.rateLimitPerMin, 20)
  assert.equal(updated.dailyQuota, 100)
  assert.equal(updated.maxConcurrentRuns, 0)
  assert.equal(store.updateUserQuotas('missing', { rateLimitPerMin: 1 }), null)

  // Disabled user stays disabled on subsequent ensureFeishuUser call
  assert.equal(store.setUserEnabled('feishu_ou_team_1', false), true)
  const stillDisabled = store.ensureFeishuUser({ openId: 'ou_team_1', name: 'Renamed While Disabled' })
  assert.equal(stillDisabled.created, false)
  assert.equal(stillDisabled.user.enabled, false)
  assert.equal(stillDisabled.user.name, '张三丰')
})

test('admin flag defaults to none, persists across store restarts, and supports setAdmin', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-admin-'))
  const dbPath = join(dir, 'gateway.sqlite')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const first = createGatewayStore(dbPath)
  try {
    const user = first.createUser({ id: 'alice', name: 'Alice' })
    assert.equal(user.admin, false)
    assert.equal(first.isAdmin('alice'), false)
    assert.equal(first.isAdmin('missing'), false)
    assert.equal(first.setAdmin('missing', true), false)
    assert.equal(first.setAdmin('alice', true), true)
    assert.equal(first.isAdmin('alice'), true)
    assert.equal(first.getUser('alice').admin, true)
  } finally {
    first.close()
  }

  const reopened = createGatewayStore(dbPath)
  try {
    assert.equal(reopened.isAdmin('alice'), true)
    assert.equal(reopened.setAdmin('alice', false), true)
    assert.equal(reopened.isAdmin('alice'), false)
  } finally {
    reopened.close()
  }
})

test('bot ownership: atomic private claim, member grants, disabled grantees, and clearBot', (t) => {
  const { store } = withTempStore(t)
  store.createUser({ id: 'u1', name: 'Alice' })
  store.createUser({ id: 'u2', name: 'Bob' })
  store.createUser({ id: 'u3', name: 'Carol' })
  assert.equal(store.setUserEnabled('u3', false), true)

  assert.equal(store.claimBot('u1', 'b1'), true)
  assert.equal(store.ownerOf('b1'), 'u1')
  assert.equal(store.ownerOf('missing'), null)
  assert.equal(store.hasGrant('u1', 'b1'), true)
  // A freshly claimed bot is private and has no sender-name prefix implication.
  assert.equal(store.isBotShared('b1'), false)

  // Reject nonexistent/disabled claim targets and foreign claims without partial writes.
  assert.equal(store.claimBot('ghost', 'b2'), false)
  assert.equal(store.ownerOf('b2'), null)
  assert.equal(store.hasGrant('ghost', 'b2'), false)
  assert.equal(store.claimBot('u3', 'b2'), false)
  assert.equal(store.ownerOf('b2'), null)
  assert.equal(store.hasGrant('u3', 'b2'), false)
  assert.equal(store.claimBot('u2', 'b1'), false)
  assert.equal(store.ownerOf('b1'), 'u1')
  assert.equal(store.hasGrant('u2', 'b1'), false)

  assert.deepEqual(store.listBotMembers('b1'), [
    { id: 'u1', name: 'Alice', granted: true, owner: true },
    { id: 'u2', name: 'Bob', granted: false, owner: false },
  ])

  // Nonexistent/disabled grant targets are rejected; enabled members can be granted.
  assert.equal(store.setBotMember('b1', 'ghost', true), false)
  assert.equal(store.hasGrant('ghost', 'b1'), false)
  assert.equal(store.setBotMember('b1', 'u3', true), false)
  assert.equal(store.hasGrant('u3', 'b1'), false)
  assert.equal(store.grantBot({ userId: 'u3', botId: 'b1' }), false)
  assert.equal(store.hasGrant('u3', 'b1'), false)
  assert.equal(store.setBotMember('b1', 'u2', true), true)
  assert.equal(store.hasGrant('u2', 'b1'), true)
  // Multiple members on a bot that started private keep shared-sender formatting/privacy behavior.
  assert.equal(store.isBotShared('b1'), true)

  // Owner membership cannot be revoked through either API.
  assert.equal(store.setBotMember('b1', 'u1', false), false)
  assert.equal(store.revokeGrant('u1', 'b1'), false)
  assert.equal(store.hasGrant('u1', 'b1'), true)
  assert.equal(store.ownerOf('b1'), 'u1')

  // Disabled grantees remain listed so admins can see/revoke them; disabled non-grantees do not.
  assert.equal(store.setUserEnabled('u2', false), true)
  assert.deepEqual(store.listBotMembers('b1'), [
    { id: 'u1', name: 'Alice', granted: true, owner: true },
    { id: 'u2', name: 'Bob', granted: true, owner: false },
  ])
  assert.equal(store.setBotMember('b1', 'u2', false), true)
  assert.equal(store.hasGrant('u2', 'b1'), false)
  assert.deepEqual(store.listBotMembers('b1'), [
    { id: 'u1', name: 'Alice', granted: true, owner: true },
  ])
  assert.equal(store.isBotShared('b1'), false)

  assert.equal(store.clearBot('b1'), true)
  assert.equal(store.ownerOf('b1'), null)
  assert.equal(store.hasGrant('u1', 'b1'), false)
  assert.equal(store.isBotShared('b1'), false)
  assert.deepEqual(store.listBotMembers('b1'), [
    { id: 'u1', name: 'Alice', granted: false, owner: false },
  ])
  assert.equal(store.clearBot('b1'), false)
})
