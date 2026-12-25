// Bearer-token-only authentication, loopback bind guard, query-secret rejection,
// trustedProxy real client IP extraction, IP failure lockout, Origin validation,
// and per-user sliding-window rate limiting. Cookie / Feishu / OAuth auth removed.
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'

export const TOKEN_PREFIX = 'dke_live_'
export const TRANSFER_TICKET_PREFIX = 'dke_xfer_'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])
const LOOPBACK_SOCKET_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const QUERY_SECRET_KEYS = new Set(['token', 'api_key', 'apikey', 'access_token', 'auth', 'bearer', 'key', 'ticket'])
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

export function generateTransferTicket() {
  const raw = `${TRANSFER_TICKET_PREFIX}${randomBytes(32).toString('hex')}`
  const ticketHash = hashToken(raw)
  return { raw, ticketHash }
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

export function validateMemberPin(raw) {
  if (raw === null || raw === undefined) return null
  const trimmed = String(raw).trim()
  if (trimmed === '') return null
  if (!/^[\x21-\x7E]{4,32}$/.test(trimmed)) {
    throw Object.assign(
      new Error('Personal PIN must be 4 to 32 printable non-whitespace characters.'),
      { status: 400, code: 'edge/invalid-pin' },
    )
  }
  return trimmed
}

export function hashMemberPin(pin, saltHex = randomBytes(16).toString('hex')) {
  const clean = validateMemberPin(pin)
  if (!clean) {
    throw Object.assign(
      new Error('Personal PIN must be 4 to 32 printable non-whitespace characters.'),
      { status: 400, code: 'edge/invalid-pin' },
    )
  }
  const hashHex = scryptSync(clean, Buffer.from(saltHex, 'hex'), 32).toString('hex')
  return { pinSalt: saltHex, pinHash: hashHex }
}

export function verifyMemberPin(pin, pinSalt, pinHash) {
  if (typeof pin !== 'string' || typeof pinSalt !== 'string' || typeof pinHash !== 'string' || !pinSalt || !pinHash) {
    return false
  }
  try {
    const clean = validateMemberPin(pin)
    if (!clean) return false
    const expected = Buffer.from(pinHash, 'hex')
    if (expected.length === 0) return false
    const actual = scryptSync(clean, Buffer.from(pinSalt, 'hex'), expected.length)
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

export function hasSecretQueryParam(url) {
  for (const key of url.searchParams.keys()) {
    if (QUERY_SECRET_KEYS.has(key.toLowerCase())) return true
  }
  return false
}

export function clientIpOf(req, { trustedProxy = false } = {}) {
  const socketIp = req?.socket?.remoteAddress || 'unknown'
  if (!trustedProxy || !LOOPBACK_SOCKET_ADDRS.has(socketIp)) {
    return socketIp
  }
  const xff = req?.headers?.['x-forwarded-for']
  if (typeof xff === 'string' && xff.trim() !== '') {
    const first = xff.split(',')[0].trim()
    if (isIP(first) !== 0) return first
  }
  const realIp = req?.headers?.['x-real-ip']
  if (typeof realIp === 'string') {
    const candidate = realIp.trim()
    if (isIP(candidate) !== 0) return candidate
  }
  return socketIp
}

export function validateMcpOrigin(req, { publicBaseUrl = null, allowedOrigins = [] } = {}) {
  const rawOrigin = req?.headers?.origin
  if (rawOrigin === undefined || rawOrigin === null || rawOrigin === '') {
    // CLI / Harness clients omit Origin; Bearer authentication is still strictly required.
    return { ok: true }
  }
  if (typeof rawOrigin !== 'string' || rawOrigin === 'null') {
    return { ok: false, status: 403, code: 'edge/forbidden-origin', message: 'Forbidden Origin header.' }
  }
  let parsed
  try {
    parsed = new URL(rawOrigin)
  } catch {
    return { ok: false, status: 403, code: 'edge/forbidden-origin', message: 'Invalid Origin header.' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, status: 403, code: 'edge/forbidden-origin', message: 'Unsupported Origin protocol.' }
  }
  const normalized = parsed.origin
  if (publicBaseUrl) {
    try {
      if (new URL(publicBaseUrl).origin === normalized) return { ok: true }
    } catch { /* ignore invalid configured base */ }
  }
  for (const allowed of allowedOrigins) {
    try {
      if (new URL(allowed).origin === normalized) return { ok: true }
    } catch { /* ignore invalid entry */ }
  }
  const hostHeader = typeof req?.headers?.host === 'string' ? req.headers.host.trim() : ''
  if (hostHeader !== '' && (normalized === `http://${hostHeader}` || normalized === `https://${hostHeader}`)) {
    return { ok: true }
  }
  return { ok: false, status: 403, code: 'edge/forbidden-origin', message: 'Cross-site Origin is not allowed.' }
}

export function createGatewayAuth(store, {
  now = Date.now,
  authFailureLimit = AUTH_FAILURE_LIMIT,
  authLockoutMs = AUTH_LOCKOUT_MS,
  trustedProxy = false,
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
      return {
        ok: false,
        status: 400,
        code: 'edge/token-in-query',
        message: 'Tokens must be sent in the Authorization Bearer header, never in query parameters.',
      }
    }
    const ip = clientIpOf(req, { trustedProxy })
    const retryAfter = checkIpLocked(ip, ts)
    if (retryAfter > 0) {
      return {
        ok: false,
        status: 429,
        code: 'edge/auth-locked',
        message: 'Too many failed authentication attempts.',
        retryAfter,
      }
    }
    // Strictly Bearer token ONLY — Cookie headers are ignored and never grant access.
    const header = typeof req?.headers?.authorization === 'string' ? req.headers.authorization : ''
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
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
    return { ok: true, user, token: record, authType: 'bearer', ip }
  }

  function checkRateLimit(user) {
    if (user.rateLimitPerMin === 0) return { ok: true }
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

  async function recheckAccess({ userId, tokenId, botId, backend }) {
    const user = store.getUser(userId)
    if (!user || !user.enabled) {
      return { ok: false, status: 401, code: 'edge/user-disabled', message: 'User account is disabled.' }
    }
    const token = tokenId ? store.getTokenById(tokenId) : null
    if (!token || token.revokedAt !== null || token.userId !== userId) {
      return { ok: false, status: 401, code: 'edge/token-revoked', message: 'Token has been revoked.' }
    }
    if (botId) {
      if (!store.hasGrant(userId, botId)) {
        return { ok: false, status: 403, code: 'edge/grant-revoked', message: 'Bot access is no longer granted.' }
      }
      const bot = await backend.getBot(botId)
      if (!bot || bot.externalAccess !== true || bot.isMain === true) {
        return { ok: false, status: 403, code: 'edge/bot-unavailable', message: 'Bot is not available for external access.' }
      }
      return { ok: true, user, token, bot }
    }
    return { ok: true, user, token, bot: null }
  }

  return { authenticate, checkRateLimit, recheckAccess }
}
