// Bearer Token auth, loopback guard, query-secret rejection, IP failure lockout,
// and per-user sliding-window rate limiting.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export const TOKEN_PREFIX = 'dke_live_'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])
const QUERY_SECRET_KEYS = new Set(['token', 'api_key', 'apikey', 'access_token', 'auth', 'bearer', 'key'])
const AUTH_WINDOW_MS = 60_000
const AUTH_FAILURE_LIMIT = 10
const AUTH_LOCKOUT_MS = 5 * 60_000
const RATE_WINDOW_MS = 60_000
const LAST_USED_THROTTLE_MS = 60_000

export function assertLoopbackHost(host) {
  const normalized = String(host ?? '').trim().toLowerCase()
  if (!LOOPBACK_HOSTS.has(normalized)) {
    throw new Error(`edge-gateway refuses non-loopback bind host "${normalized}". Bind 127.0.0.1 and expose via reverse proxy/tunnel.`)
  }
  return normalized
}

export function generateToken() {
  const raw = `${TOKEN_PREFIX}${randomBytes(32).toString('hex')}`
  const tokenHash = hashToken(raw)
  const tokenPrefix = raw.slice(0, TOKEN_PREFIX.length + 8)
  return { raw, tokenHash, tokenPrefix }
}

export function hashToken(raw) {
  return createHash('sha256').update(String(raw ?? ''), 'utf8').digest('hex')
}

export function verifyTokenHash(rawToken, storedHex) {
  if (typeof rawToken !== 'string' || typeof storedHex !== 'string' || storedHex.length !== 64) return false
  const actual = createHash('sha256').update(rawToken, 'utf8').digest()
  let expected
  try {
    expected = Buffer.from(storedHex, 'hex')
  } catch {
    return false
  }
  if (expected.length !== actual.length) return false
  return timingSafeEqual(actual, expected)
}

export function hasSecretQueryParam(url) {
  for (const key of url.searchParams.keys()) {
    if (QUERY_SECRET_KEYS.has(key.toLowerCase())) return true
  }
  return false
}

export function clientIpOf(req) {
  // Always read the loopback/peer socket address directly; never trust spoofable X-Forwarded-For.
  return req.socket?.remoteAddress || 'unknown'
}

export function createGatewayAuth(store, {
  now = Date.now,
  authFailureLimit = AUTH_FAILURE_LIMIT,
  authLockoutMs = AUTH_LOCKOUT_MS,
} = {}) {
  const failuresByIp = new Map() // ip -> { timestamps: number[], lockedUntil: number }
  const rateByUser = new Map() // userId -> number[]
  const lastTouchByToken = new Map() // tokenId -> number

  function checkIpLocked(ip, ts) {
    const entry = failuresByIp.get(ip)
    if (!entry) return 0
    if (entry.lockedUntil > ts) return Math.ceil((entry.lockedUntil - ts) / 1000)
    entry.timestamps = entry.timestamps.filter(t => ts - t < AUTH_WINDOW_MS)
    if (entry.timestamps.length === 0 && entry.lockedUntil <= ts) {
      failuresByIp.delete(ip)
    }
    return 0
  }

  function recordAuthFailure(ip, ts) {
    let entry = failuresByIp.get(ip)
    if (!entry) {
      entry = { timestamps: [], lockedUntil: 0 }
      failuresByIp.set(ip, entry)
    }
    entry.timestamps = entry.timestamps.filter(t => ts - t < AUTH_WINDOW_MS)
    entry.timestamps.push(ts)
    if (entry.timestamps.length >= authFailureLimit) {
      entry.lockedUntil = ts + authLockoutMs
    }
  }

  function authenticate(req, url) {
    const ts = now()
    if (hasSecretQueryParam(url)) {
      return { ok: false, status: 400, code: 'edge/token-in-query', message: 'Tokens must be sent in the Authorization header, never in query parameters.' }
    }
    const ip = clientIpOf(req)
    const retryAfter = checkIpLocked(ip, ts)
    if (retryAfter > 0) {
      return { ok: false, status: 429, code: 'edge/auth-locked', message: 'Too many failed authentication attempts.', retryAfter }
    }
    const header = String(req.headers.authorization ?? '')
    const match = /^Bearer\s+(\S+)$/i.exec(header)
    if (!match) {
      recordAuthFailure(ip, ts)
      return { ok: false, status: 401, code: 'edge/unauthorized', message: 'Missing or malformed Bearer token.' }
    }
    const raw = match[1]
    if (!raw.startsWith(TOKEN_PREFIX)) {
      recordAuthFailure(ip, ts)
      return { ok: false, status: 401, code: 'edge/unauthorized', message: 'Invalid Bearer token.' }
    }
    const record = store.getTokenByHash(hashToken(raw))
    if (!record || record.revokedAt !== null || !verifyTokenHash(raw, record.tokenHash)) {
      recordAuthFailure(ip, ts)
      return { ok: false, status: 401, code: 'edge/unauthorized', message: 'Invalid or revoked Bearer token.' }
    }
    const user = store.getUser(record.userId)
    if (!user || !user.enabled) {
      recordAuthFailure(ip, ts)
      return { ok: false, status: 401, code: 'edge/user-disabled', message: 'User account is disabled.' }
    }
    failuresByIp.delete(ip)
    const lastTouch = lastTouchByToken.get(record.id) ?? 0
    if (ts - lastTouch >= LAST_USED_THROTTLE_MS) {
      lastTouchByToken.set(record.id, ts)
      store.touchToken(record.id)
    }
    return { ok: true, user, token: record, ip }
  }

  function checkRateLimit(user) {
    const ts = now()
    const limit = Number.isInteger(user.rateLimitPerMin) && user.rateLimitPerMin > 0 ? user.rateLimitPerMin : 30
    let timestamps = rateByUser.get(user.id) ?? []
    timestamps = timestamps.filter(t => ts - t < RATE_WINDOW_MS)
    if (timestamps.length >= limit) {
      const oldest = timestamps[0]
      const retryAfter = Math.max(1, Math.ceil((RATE_WINDOW_MS - (ts - oldest)) / 1000))
      rateByUser.set(user.id, timestamps)
      return { ok: false, status: 429, code: 'edge/rate-limited', message: 'Rate limit exceeded.', retryAfter }
    }
    timestamps.push(ts)
    rateByUser.set(user.id, timestamps)
    return { ok: true }
  }

  return { authenticate, checkRateLimit }
}
