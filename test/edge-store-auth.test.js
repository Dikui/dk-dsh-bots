import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import {
  assertLoopbackHost,
  createGatewayAuth,
  generateToken,
  hashToken,
  verifyTokenHash,
} from '../src/edge/auth.js'
import { createGatewayStore, readGatewayConfig, writeGatewayConfig } from '../src/edge/store.js'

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
