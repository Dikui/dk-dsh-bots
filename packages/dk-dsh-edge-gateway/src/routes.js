// Stateless REST router for Phase 1 pure interaction (7 `/v1/*` endpoints) plus
// read-only static mobile Web (PWA) shell routes served from a strict allowlist.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import {
  OAUTH_STATE_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  generateWebSessionToken,
  hashToken,
  parseCookies,
} from './auth.js'
import {
  exchangeFeishuOAuthUser,
  isAllowedPushUrl,
  normalizeFeishuConfig,
  parseFeishuRecipient,
} from './push.js'

const DEFAULT_UI_KIT = Object.freeze({
  themes: {},
  inks: {
    deepseek: ['#4D6BFE', '#6A84FF'],
    black: ['#000000', '#FFFFFF'],
    gray: ['#8A8F98', '#6E737B'],
    blue: ['#2563EB', '#3B82F6'],
    green: ['#10B981', '#059669'],
    violet: ['#8B5CF6', '#7C3AED'],
    tangerine: ['#FF6900', '#FF8A2E'],
  },
  gradients: { aurora: [[0, '#A4FFB0'], [0.42, '#00F0E4'], [1, '#2E9EF7']] },
  shapes: {
    'dk-pebble': {
      label: 'DK Pebble',
      body: 'M12 56C12 29 29 12 50 12C71 12 88 29 88 54C88 79 71 92 48 92C25 92 12 79 12 56Z',
      paints: [],
      eyes: [[52, 54, 7.6, 18, -8], [74, 49, 6.2, 18, -12]],
      nonzero: true,
    },
  },
  aliases: {},
  pickerShapes: ['dk-pebble'],
  characterColors: ['deepseek', 'blue', 'green', 'violet', 'tangerine'],
  defaults: {
    shapes: ['dk-pebble'],
    colors: ['deepseek', 'blue', 'green', 'violet', 'tangerine'],
    fallbackShape: 'dk-pebble',
  },
})

const MAX_BODY_BYTES = 5 * 1024 * 1024
const DEFAULT_WEB_DIR = fileURLToPath(new URL('./web', import.meta.url))
const ALLOWED_PUSH_DRIVERS = new Set(['bark', 'webhook', 'feishu'])

function buildPwaCsp(allowFeishuFrames = false) {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob: https:",
    "connect-src 'self'",
    "object-src 'none'",
    allowFeishuFrames
      ? "frame-ancestors 'self' https://*.feishu.cn https://*.larksuite.com"
      : "frame-ancestors 'none'",
    "base-uri 'self'",
  ].join('; ')
}

const STATIC_FILES = new Map([
  ['/', { file: 'index.html', contentType: 'text/html; charset=utf-8', cacheControl: 'no-store', isHtml: true }],
  ['/index.html', { file: 'index.html', contentType: 'text/html; charset=utf-8', cacheControl: 'no-store', isHtml: true }],
  ['/manifest.webmanifest', { file: 'manifest.webmanifest', contentType: 'application/manifest+json; charset=utf-8', cacheControl: 'no-cache', isHtml: false }],
  ['/icon.svg', { file: 'icon.svg', contentType: 'image/svg+xml; charset=utf-8', cacheControl: 'public, max-age=3600', isHtml: false }],
  ['/styles.css', { file: 'styles.css', contentType: 'text/css; charset=utf-8', cacheControl: 'no-cache', isHtml: false }],
  ['/admin.css', { file: 'admin.css', contentType: 'text/css; charset=utf-8', cacheControl: 'no-cache', isHtml: false }],
  ['/admin.js', { file: 'admin.js', contentType: 'application/javascript; charset=utf-8', cacheControl: 'no-cache', isHtml: false }],
  ['/markdown.js', { file: 'markdown.js', contentType: 'application/javascript; charset=utf-8', cacheControl: 'no-cache', isHtml: false }],
  ['/app.js', { file: 'app.js', contentType: 'application/javascript; charset=utf-8', cacheControl: 'no-cache', isHtml: false }],
])

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  })
  res.end(body)
}

function sendText(res, status, text) {
  const body = String(text ?? '')
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function sendError(res, status, code, message, extraHeaders = {}) {
  sendJson(res, status, { error: message, errorCode: code }, extraHeaders)
}

function sendRedirect(res, location, extraHeaders = {}) {
  res.writeHead(302, {
    location,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...extraHeaders,
  })
  res.end()
}

function formatCookie(name, value, { path = '/', maxAge = 0, secure = false, httpOnly = true, sameSite = 'Lax' } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, `Max-Age=${Math.max(0, Math.trunc(maxAge))}`, `SameSite=${sameSite}`]
  if (httpOnly) parts.push('HttpOnly')
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

function buildSafeReturnPath(bot, run) {
  const params = new URLSearchParams()
  if (typeof bot === 'string' && bot.trim() !== '') params.set('bot', bot.trim().slice(0, 128))
  if (typeof run === 'string' && run.trim() !== '') params.set('run', run.trim().slice(0, 128))
  const qs = params.toString()
  return qs ? `/?${qs}` : '/'
}

function safeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error('Request body exceeds 5 MB limit.'), { status: 413, code: 'edge/payload-too-large' })
    }
    chunks.push(chunk)
  }
  if (total === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    throw Object.assign(new Error('Malformed JSON body.'), { status: 400, code: 'edge/invalid-json' })
  }
}

export function createEdgeRequestHandler({
  store,
  auth,
  backend,
  runs,
  pushDispatcher,
  allowInsecureLoopbackPush = false,
  feishu = null,
  fetchFn = globalThis.fetch,
  webDir = DEFAULT_WEB_DIR,
}) {
  const assetCache = new Map()
  // Auto-provisioned user IDs embed Feishu open_id. Never send the directory's
  // raw identifiers to Bot owners. Handles expire on gateway restart.
  const memberKey = randomBytes(32)
  const memberHandle = (botId, userId) => createHmac('sha256', memberKey).update(JSON.stringify([botId, userId])).digest('base64url')
  const feishuCfg = normalizeFeishuConfig(feishu)
  const feishuAuthOnly = Boolean(feishuCfg?.authOnly)
  const publicBotIds = new Set(feishuCfg?.autoProvision ? feishuCfg.defaultBotIds : [])
  const hasPublicBotAccess = authResult => publicBotIds.size > 0 && Boolean(authResult?.user?.feishuOpenId || authResult?.authType === 'cookie')
  const canAccessBot = (authResult, botId) => store.hasGrant(authResult.user.id, botId) || (hasPublicBotAccess(authResult) && publicBotIds.has(botId))
  // A token is never an admin credential, even when issued to an administrator.
  const isAdmin = auth => auth.authType === 'cookie' && store.isAdmin(auth.user.id)
  const manages = (auth, id) => auth.authType === 'cookie' && !publicBotIds.has(id) &&
    store.hasGrant(auth.user.id, id) && (isAdmin(auth) || store.ownerOf(id) === auth.user.id)
  const listAccessibleBotIds = authResult => new Set([
    ...store.listGrantedBotIds(authResult.user.id),
    ...(hasPublicBotAccess(authResult) ? publicBotIds : []),
  ])
  const attachEdgeGrants = (data, authResult, botId) => {
    if (!data || typeof data !== 'object') return data
    if (Array.isArray(data.edgeGrants)) return data
    const edgeGrants = []
    if (publicBotIds.has(botId)) edgeGrants.push('飞书团队公开共享')
    if (store.hasGrant(authResult.user.id, botId)) {
      edgeGrants.push(store.isBotShared?.(botId) ? '已授权（共享）' : '已授权（专属）')
    }
    return { ...data, edgeGrants }
  }
  const pwaCsp = buildPwaCsp(Boolean(feishuCfg))
  const oauthStates = new Map()
  const OAUTH_STATE_TTL_MS = 10 * 60 * 1000
  const MAX_OAUTH_STATES = 200

  function pruneOAuthStates(nowMs = Date.now()) {
    for (const [key, entry] of oauthStates) {
      if (entry.expiresAt <= nowMs) oauthStates.delete(key)
    }
    while (oauthStates.size >= MAX_OAUTH_STATES) {
      const oldestKey = oauthStates.keys().next().value
      if (oldestKey === undefined) break
      oauthStates.delete(oldestKey)
    }
  }

  function isSecureRequest(req) {
    const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase()
    if (xfProto === 'https') return true
    const hostHeader = String(req.headers.host || '').split(':')[0].trim().toLowerCase()
    if (allowInsecureLoopbackPush && (hostHeader === '127.0.0.1' || hostHeader === 'localhost' || hostHeader === '::1')) {
      return false
    }
    if (feishuCfg?.webBaseUrl?.startsWith('https://')) return true
    return false
  }

  function resolveCallbackUrl(req) {
    if (feishuCfg?.webBaseUrl) {
      return `${feishuCfg.webBaseUrl.replace(/\/+$/, '')}/v1/auth/feishu/callback`
    }
    const proto = isSecureRequest(req) ? 'https' : 'http'
    const host = String(req.headers.host || '127.0.0.1')
    return `${proto}://${host}/v1/auth/feishu/callback`
  }

  async function serveStatic(res, method, entry) {
    if (method !== 'GET' && method !== 'HEAD') {
      return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
    }
    let body = assetCache.get(entry.file)
    if (!body) {
      try {
        body = await readFile(join(webDir, entry.file))
        if (process.env.NODE_ENV === 'production') {
          assetCache.set(entry.file, body)
        }
      } catch {
        return sendError(res, 404, 'edge/not-found', 'Not found.')
      }
    }
    const headers = {
      'content-type': entry.contentType,
      'cache-control': entry.cacheControl,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-length': body.byteLength,
      ...(entry.isHtml ? { 'content-security-policy': pwaCsp } : {}),
    }
    res.writeHead(200, headers)
    if (method === 'HEAD') res.end()
    else res.end(body)
  }

  return async function handleRequest(req, res) {
    const startedAt = Date.now()
    let userId = null
    let tokenId = null
    let ip = req.socket?.remoteAddress || 'unknown'
    let pathname = '/'

    res.once('finish', () => {
      try {
        store.recordAudit({
          userId,
          tokenId,
          ip,
          method: req.method || 'UNKNOWN',
          path: pathname,
          status: res.statusCode || 500,
          durationMs: Date.now() - startedAt,
        })
      } catch { /* never throw from finish audit */ }
    })

    try {
      let url
      try {
        url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
      } catch {
        return sendError(res, 400, 'edge/invalid-url', 'Malformed request URL.')
      }
      pathname = url.pathname
      const method = (req.method || 'GET').toUpperCase()

      // Static PWA shell (unauthenticated, zero business data leaked)
      if (pathname === '/web' || pathname === '/web/') {
        if (method !== 'GET' && method !== 'HEAD') {
          return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
        }
        res.writeHead(302, {
          location: `/${url.search || ''}`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
        })
        res.end()
        return
      }
      const staticEntry = STATIC_FILES.get(pathname)
      if (staticEntry) {
        if (
          feishuAuthOnly
          && method === 'GET'
          && (pathname === '/' || pathname === '/index.html')
          && !url.searchParams.has('auth_error')
          && url.searchParams.get('logged_out') !== '1'
        ) {
          const cookieCheck = auth.authenticateCookie?.(req)
          if (!cookieCheck?.ok) {
            const retParams = new URLSearchParams()
            const bot = url.searchParams.get('bot')
            const run = url.searchParams.get('run')
            if (bot) retParams.set('bot', bot)
            if (run) retParams.set('run', run)
            const qs = retParams.toString()
            return sendRedirect(res, qs ? `/v1/auth/feishu/start?${qs}` : '/v1/auth/feishu/start')
          }
        }
        return serveStatic(res, method, staticEntry)
      }

      // 1. GET /v1/health (unauthenticated minimal probe)
      if (pathname === '/v1/health') {
        if (method !== 'GET') return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
        const hostState = backend.getHostState()
        return sendJson(res, 200, { ok: true, writable: Boolean(hostState?.writable) })
      }

      // 1b. Auth discovery, shared UI kit, & Feishu OAuth endpoints
      if (pathname === '/v1/auth/config') {
        if (method !== 'GET') return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
        return sendJson(res, 200, {
          authMode: feishuAuthOnly ? 'feishu' : 'token',
          feishuEnabled: Boolean(feishuCfg),
          ...(feishuCfg?.autoProvision ? { feishuAutoProvision: true } : {}),
        })
      }

      if (pathname === '/v1/ui-kit') {
        if (method !== 'GET') return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
        const uiKitJson = JSON.stringify(backend?.getUiKit?.() ?? DEFAULT_UI_KIT)
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'public, max-age=3600',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          'content-length': Buffer.byteLength(uiKitJson),
        })
        res.end(uiKitJson)
        return
      }

      if (pathname === '/v1/auth/feishu/start') {
        if (method !== 'GET') return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
        if (!feishuCfg) {
          return sendError(res, 400, 'edge/feishu-not-configured', 'Feishu OAuth is not configured on this gateway.')
        }
        pruneOAuthStates()
        const rawState = randomBytes(24).toString('base64url')
        oauthStates.set(hashToken(rawState), {
          bot: url.searchParams.get('bot') || '',
          run: url.searchParams.get('run') || '',
          expiresAt: Date.now() + OAUTH_STATE_TTL_MS,
        })
        const authorizeUrl = new URL(`${feishuCfg.authorizeBaseUrl}/open-apis/authen/v1/authorize`)
        authorizeUrl.searchParams.set('client_id', feishuCfg.appId)
        authorizeUrl.searchParams.set('response_type', 'code')
        authorizeUrl.searchParams.set('redirect_uri', resolveCallbackUrl(req))
        authorizeUrl.searchParams.set('state', rawState)
        const stateCookie = formatCookie(OAUTH_STATE_COOKIE_NAME, rawState, {
          path: '/v1/auth/feishu',
          maxAge: 600,
          secure: isSecureRequest(req),
          httpOnly: true,
          sameSite: 'Lax',
        })
        return sendRedirect(res, authorizeUrl.toString(), { 'set-cookie': stateCookie })
      }

      if (pathname === '/v1/auth/feishu/callback') {
        if (method !== 'GET') return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
        const secure = isSecureRequest(req)
        const clearStateCookie = formatCookie(OAUTH_STATE_COOKIE_NAME, '', {
          path: '/v1/auth/feishu',
          maxAge: 0,
          secure,
          httpOnly: true,
          sameSite: 'Lax',
        })
        if (!feishuCfg) {
          return sendRedirect(res, '/?auth_error=not_configured', { 'set-cookie': clearStateCookie })
        }
        if (url.searchParams.has('error')) {
          return sendRedirect(res, '/?auth_error=denied', { 'set-cookie': clearStateCookie })
        }
        const code = url.searchParams.get('code') || ''
        const stateParam = url.searchParams.get('state') || ''
        const cookieState = parseCookies(req.headers.cookie).get(OAUTH_STATE_COOKIE_NAME) || ''
        const stateHash = stateParam ? hashToken(stateParam) : ''
        const saved = stateHash ? oauthStates.get(stateHash) : undefined
        if (saved) oauthStates.delete(stateHash)
        if (
          !code
          || !stateParam
          || !cookieState
          || !safeEqualStrings(stateParam, cookieState)
          || !saved
          || saved.expiresAt <= Date.now()
        ) {
          return sendRedirect(res, '/?auth_error=invalid_state', { 'set-cookie': clearStateCookie })
        }
        const exchanged = await exchangeFeishuOAuthUser({
          feishu: feishuCfg,
          code,
          redirectUri: resolveCallbackUrl(req),
          fetchFn,
          allowInsecureLoopbackPush,
        })
        if (!exchanged.ok) {
          return sendRedirect(res, '/?auth_error=oauth_failed', { 'set-cookie': clearStateCookie })
        }
        let matchedUser = store.getUserByFeishuOpenId?.(exchanged.openId)
        if (!matchedUser && feishuCfg.autoProvision) {
          const provisioned = store.ensureFeishuUser?.({
            openId: exchanged.openId,
            name: exchanged.name,
            rateLimitPerMin: feishuCfg.defaultRateLimitPerMin,
            dailyQuota: feishuCfg.defaultDailyQuota,
            maxConcurrentRuns: feishuCfg.defaultMaxConcurrentRuns,
            defaultPushPrivacy: feishuCfg.defaultPushPrivacy,
            webBaseUrl: feishuCfg.webBaseUrl,
          })
          matchedUser = provisioned?.user ?? null
        } else if (
          matchedUser
          && matchedUser.enabled
          && feishuCfg.autoProvision
          && matchedUser.id.startsWith('feishu_')
          && exchanged.name
          && exchanged.name !== matchedUser.name
        ) {
          store.updateUserName?.(matchedUser.id, exchanged.name)
        }
        if (!matchedUser) {
          return sendRedirect(res, '/?auth_error=not_authorized', { 'set-cookie': clearStateCookie })
        }
        if (!matchedUser.enabled) {
          return sendRedirect(res, '/?auth_error=user_disabled', { 'set-cookie': clearStateCookie })
        }
        store.pruneExpiredWebSessions?.()
        const { raw: sessionRaw, tokenHash: sessionHash } = generateWebSessionToken()
        store.createWebSession({
          id: `ws_${randomBytes(8).toString('hex')}`,
          userId: matchedUser.id,
          sessionHash,
          feishuOpenId: exchanged.openId,
          expiresAt: Date.now() + SESSION_TTL_MS,
        })
        const sessionCookie = formatCookie(SESSION_COOKIE_NAME, sessionRaw, {
          path: '/',
          maxAge: Math.floor(SESSION_TTL_MS / 1000),
          secure,
          httpOnly: true,
          sameSite: 'Lax',
        })
        return sendRedirect(res, buildSafeReturnPath(saved.bot, saved.run), {
          'set-cookie': [clearStateCookie, sessionCookie],
        })
      }

      if (pathname === '/v1/auth/logout') {
        if (method !== 'POST') return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
        const cookieRaw = parseCookies(req.headers.cookie).get(SESSION_COOKIE_NAME)
        if (cookieRaw && req.headers['x-dke-csrf'] !== '1') {
          return sendError(res, 403, 'edge/csrf-required', 'Missing CSRF header.')
        }
        if (cookieRaw) {
          const rec = store.getWebSessionByHash?.(hashToken(cookieRaw))
          if (rec) store.revokeWebSession?.(rec.id)
        }
        const clearSessionCookie = formatCookie(SESSION_COOKIE_NAME, '', {
          path: '/',
          maxAge: 0,
          secure: isSecureRequest(req),
          httpOnly: true,
          sameSite: 'Lax',
        })
        return sendJson(res, 200, { ok: true }, { 'set-cookie': clearSessionCookie })
      }

      // Authenticate everything else under /v1/* so attackers cannot probe route existence.
      if (!pathname.startsWith('/v1/')) {
        return sendError(res, 404, 'edge/not-found', 'Not found.')
      }

      const authResult = auth.authenticate(req, url)
      if (!authResult.ok) {
        const headers = authResult.retryAfter ? { 'retry-after': String(authResult.retryAfter) } : {}
        return sendError(res, authResult.status, authResult.code, authResult.message, headers)
      }
      if (authResult.authType === 'cookie' && method !== 'GET' && method !== 'HEAD' && req.headers['x-dke-csrf'] !== '1') {
        return sendError(res, 403, 'edge/csrf-required', 'Missing CSRF header.')
      }
      userId = authResult.user.id
      const canCreateBot = authResult.authType === 'cookie' && typeof backend.createEdgeBot === 'function'
      tokenId = authResult.token?.id ?? null
      ip = authResult.ip

      const rateResult = auth.checkRateLimit(authResult.user)
      if (!rateResult.ok) {
        return sendError(res, rateResult.status, rateResult.code, rateResult.message, { 'retry-after': String(rateResult.retryAfter) })
      }

      // 2. GET /v1/sync
      if (pathname === '/v1/sync') {
        if (method !== 'GET') return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
        const hostState = backend.getHostState()
        const granted = listAccessibleBotIds(authResult)
        const allBots = await backend.listBots()
        const bots = allBots
          .filter(bot => granted.has(bot.id))
          .map(bot => ({
            id: bot.id,
            name: bot.name,
            role: typeof bot.role === 'string' ? bot.role : '',
            color: typeof bot.color === 'string' ? bot.color : null,
            avatarShape: typeof bot.avatarShape === 'string' ? bot.avatarShape : null,
            isMain: Boolean(bot.isMain),
            pinned: bot.pinned === true,
            hidden: bot.hidden === true,
            canCopy: authResult.authType === 'cookie' && typeof backend.copyEdgeBot === 'function',
            canManage: manages(authResult, bot.id),
            canShare: manages(authResult, bot.id) && (!bot.isMain || isAdmin(authResult)),
            capabilities: Array.isArray(bot.capabilities) ? bot.capabilities : [],
            model: typeof bot.model === 'string' ? bot.model : '',
            running: Boolean(bot.running),
            lastPreview: bot.lastPreview ?? '',
            lastTime: Number.isFinite(bot.lastTime) ? bot.lastTime : null,
            cursor: bot.cursor ?? null,
          }))
        const activeRuns = []
        for (const bot of bots) {
          const runsForBot = store.listActiveRunsByBot?.(bot.id) ?? []
          for (const run of runsForBot) {
            if (run.userId !== userId) continue
            activeRuns.push({
              runId: run.runId,
              botId: run.botId,
              botName: run.botName || bot.name,
              status: run.status,
              createdAt: run.createdAt,
            })
          }
        }
        return sendJson(res, 200, {
          user: { id: authResult.user.id, name: authResult.user.name },
          canCreateBot,
          isAdmin: isAdmin(authResult) && typeof backend.updateEdgeAdminSettings === 'function',
          writable: Boolean(hostState?.writable),
          revision: hostState?.revision ?? 0,
          bots,
          activeRuns,
        })
      }

      if (pathname === '/v1/bots' && method === 'POST' && canCreateBot) {
        if (!backend.getHostState()?.writable) return sendError(res, 503, 'edge/host-read-only', '当前为只读模式。')
        const body = await readJsonBody(req)
        if (!body || typeof body !== 'object' || Array.isArray(body)) return sendError(res, 400, 'edge/invalid-body', '请填写 Bot 信息。')
        if (Object.keys(body).some(key => !['name', 'role', 'instructions'].includes(key))) {
          return sendError(res, 403, 'edge/forbidden', '仅支持设置名称、角色和指令。')
        }
        const { name, role = '', instructions = '' } = body
        if (typeof name !== 'string' || !name.trim() || name.length > 40 || typeof role !== 'string' || role.length > 24 || typeof instructions !== 'string' || instructions.length > 8000) {
          return sendError(res, 400, 'edge/invalid-body', '名称须为 1–40 个字符，角色最多 24 个字符，指令最多 8000 个字符。')
        }
        const { id } = await backend.createEdgeBot({ name: name.trim(), role: role.trim(), instructions: instructions.trim() })
        if (!store.claimBot(userId, id)) return sendError(res, 409, 'edge/claim-failed', 'Bot 已创建但授权失败，请联系管理员。')
        return sendJson(res, 201, { id })
      }

      const management = /^\/v1\/bots\/([^/]+)(?:\/(copy|members|admin))?$/.exec(pathname)
      if (management && authResult.authType === 'cookie') {
        const botId = decodeURIComponent(management[1])
        const action = management[2]
        const missing = () => sendError(res, 404, 'edge/not-found', 'Bot not found.')
        if (!canAccessBot(authResult, botId)) return missing()
        const body = ['POST', 'PATCH', 'PUT'].includes(method) ? await readJsonBody(req) : {}
        const bot = await backend.getBot(botId)
        if (!bot || !canAccessBot(authResult, botId)) return missing()
        if (action === 'admin' ? !isAdmin(authResult) : action !== 'copy' && !manages(authResult, botId)) return missing()
        if (method !== 'GET' && !backend.getHostState()?.writable) return sendError(res, 503, 'edge/host-read-only', '当前为只读模式。')
        if (action === 'copy' && method === 'POST' && typeof backend.copyEdgeBot === 'function') {
          if (Object.keys(body).length !== 1 || typeof body.name !== 'string' || !body.name.trim() || body.name.length > 40) {
            return sendError(res, 400, 'edge/invalid-body', '请只填写副本名称，最多 40 个字符。')
          }
          const { id } = await backend.copyEdgeBot(botId, body.name.trim())
          if (!store.claimBot(userId, id)) return sendError(res, 409, 'edge/claim-failed', '副本已创建但授权失败，请联系管理员。')
          return sendJson(res, 201, { id })
        }
        if (action === 'members' && (method === 'GET' || method === 'PUT')) {
          if (bot.isMain && !isAdmin(authResult)) return missing()
          if (method === 'PUT') {
            const target = store.listBotMembers(botId).find(m => memberHandle(botId, m.id) === body.userId)
            if (!target || typeof body.granted !== 'boolean' || (body.granted && !store.getUser(target.id)?.enabled)) {
              return sendError(res, 400, 'edge/invalid-member', '请选择有效成员。')
            }
            if (target.id === userId || store.ownerOf(botId) === target.id) return sendError(res, 403, 'edge/forbidden', '不可更改自己或创建者的授权。')
            store.setBotMember(botId, target.id, body.granted)
          }
          const members = store.listBotMembers(botId).map(({ id, name, granted, owner }) => ({
            id: memberHandle(botId, id), name, granted, owner, self: id === userId,
          }))
          return sendJson(res, 200, { members })
        }
        if (action === 'admin' && method === 'PATCH' && typeof backend.updateEdgeAdminSettings === 'function') {
          const data = await backend.updateEdgeAdminSettings(botId, body)
          return sendJson(res, 200, attachEdgeGrants(data, authResult, botId))
        }
        if (!action && method === 'DELETE' && typeof backend.deleteEdgeBot === 'function') {
          if (bot.isMain || bot.running || store.listActiveRunsByBot(botId).length) {
            return sendError(res, 409, 'edge/bot-protected', '不能删除主 Bot 或正在运行的 Bot。')
          }
          await backend.deleteEdgeBot(botId)
          store.clearBot(botId)
          return sendJson(res, 200, { ok: true })
        }
        return missing()
      }

      // 3. POST /v1/bots/:botId/turns
      const turnMatch = /^\/v1\/bots\/([^/]+)\/turns$/.exec(pathname)
      if (turnMatch) {
        if (method !== 'POST') return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
        if (!backend.getHostState()?.writable) {
          return sendError(res, 503, 'edge/host-read-only', 'Host is currently read-only.')
        }
        const botId = decodeURIComponent(turnMatch[1])
        if (!canAccessBot(authResult, botId)) return sendError(res, 404, 'edge/not-found', 'Bot not found.')
        const bot = await backend.getBot(botId)
        if (!bot) return sendError(res, 404, 'edge/not-found', 'Bot not found.')
        const body = await readJsonBody(req)
        const idempotencyKey = req.headers['idempotency-key'] ?? body.idempotencyKey
        const result = await runs.startTurn({
          user: authResult.user,
          botId,
          botName: bot.name,
          text: body.text,
          mode: body.mode,
          imageBase64: body.imageBase64,
          imageMime: body.imageMime,
          waitMs: body.waitMs,
          idempotencyKey: typeof idempotencyKey === 'string' ? idempotencyKey : undefined,
        })
        return sendJson(res, result.httpStatus, result.body)
      }

      // 4. GET /v1/runs/:runId (?format=text)
      const runMatch = /^\/v1\/runs\/([^/]+)$/.exec(pathname)
      if (runMatch) {
        if (method !== 'GET') return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
        const runId = decodeURIComponent(runMatch[1])
        const data = runs.getRun(userId, runId)
        if (url.searchParams.get('format') === 'text') {
          if (data.status === 'completed') return sendText(res, 200, data.reply ?? '')
          if (data.status === 'failed') return sendText(res, 200, data.error ?? '任务失败')
          return sendText(res, 200, data.message ?? data.status)
        }
        return sendJson(res, 200, data)
      }

      // 5. POST /v1/runs/:runId/cancel
      const cancelMatch = /^\/v1\/runs\/([^/]+)\/cancel$/.exec(pathname)
      if (cancelMatch) {
        if (method !== 'POST') return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
        if (!backend.getHostState()?.writable) {
          return sendError(res, 503, 'edge/host-read-only', 'Host is currently read-only.')
        }
        const runId = decodeURIComponent(cancelMatch[1])
        const data = await runs.cancelRun(userId, runId)
        return sendJson(res, 200, data)
      }

      // 6. GET /v1/bots/:botId/messages?after=<cursor>&before=<olderCursor>&limit=30
      const msgMatch = /^\/v1\/bots\/([^/]+)\/messages$/.exec(pathname)
      if (msgMatch) {
        if (method !== 'GET') return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
        const botId = decodeURIComponent(msgMatch[1])
        if (!canAccessBot(authResult, botId)) return sendError(res, 404, 'edge/not-found', 'Bot not found.')
        const after = url.searchParams.get('after') ?? undefined
        const before = url.searchParams.get('before') ?? undefined
        if (after && before) {
          return sendError(res, 400, 'edge/invalid-query', 'Cannot specify both after and before cursors.')
        }
        const rawLimit = Number(url.searchParams.get('limit') ?? '30')
        const limit = Number.isInteger(rawLimit) ? rawLimit : 30
        const data = await backend.listMessagesAfter(botId, { cursor: after, before, limit })
        return sendJson(res, 200, data)
      }

      // 6b. Ordinary settings never accept privileged fields, even from admins.
      const settingsMatch = /^\/v1\/bots\/([^/]+)\/settings$/.exec(pathname)
      if (settingsMatch) {
        const botId = decodeURIComponent(settingsMatch[1])
        if (!canAccessBot(authResult, botId)) return sendError(res, 404, 'edge/not-found', 'Bot not found.')
        if (method === 'GET') {
          if (typeof backend.getBotSettings !== 'function') {
            return sendError(res, 501, 'edge/not-supported', 'Bot settings are not available on this backend.')
          }
          const data = await backend.getBotSettings(botId)
          if (!data) return sendError(res, 404, 'edge/not-found', 'Bot not found.')
          return sendJson(res, 200, attachEdgeGrants(data, authResult, botId))
        }
        if (method === 'PATCH') {
          if (!backend.getHostState()?.writable) {
            return sendError(res, 503, 'edge/host-read-only', 'Host is currently read-only.')
          }
          if (typeof backend.updateBotSettings !== 'function') {
            return sendError(res, 501, 'edge/not-supported', 'Updating Bot settings is not available on this backend.')
          }
          const body = await readJsonBody(req)
          const restrictedKeys = ['permission', 'workDir', 'extraDirs', 'isMain', 'dshAccess']
          if (Object.hasOwn(body, 'hidden') && (!manages(authResult, botId) || typeof body.hidden !== 'boolean' || (body.hidden && (await backend.getBot(botId))?.isMain))) {
            return sendError(res, 403, 'edge/forbidden', '仅创建者或管理员可以隐藏非主 Bot。')
          }
          if (body && typeof body === 'object' && restrictedKeys.some(key => Object.hasOwn(body, key) && body[key] !== undefined)) {
            return sendError(res, 403, 'edge/forbidden', '请由管理员在管理设置中修改权限、工作目录与主 Bot 身份。')
          }
          const data = await backend.updateBotSettings(botId, body)
          if (!data) return sendError(res, 404, 'edge/not-found', 'Bot not found.')
          return sendJson(res, 200, attachEdgeGrants(data, authResult, botId))
        }
        return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
      }

      const capMatch = /^\/v1\/bots\/([^/]+)\/capabilities$/.exec(pathname)
      if (capMatch) {
        if (method !== 'POST') return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
        if (!backend.getHostState()?.writable) {
          return sendError(res, 503, 'edge/host-read-only', 'Host is currently read-only.')
        }
        const botId = decodeURIComponent(capMatch[1])
        if (!canAccessBot(authResult, botId)) return sendError(res, 404, 'edge/not-found', 'Bot not found.')
        if (typeof backend.setBotCapability !== 'function') {
          return sendError(res, 501, 'edge/not-supported', 'Bot capability management is not available on this backend.')
        }
        const body = await readJsonBody(req)
        if (!isAdmin(authResult)) {
          // Packs can include MCP servers. Only a known standalone skill is safe
          // to mount through the ordinary member endpoint.
          const settings = await backend.getBotSettings?.(botId)
          if (!settings?.capabilities?.some(cap => cap.name === body.name && cap.kind === 'skill')) {
            return sendError(res, 403, 'edge/forbidden', 'MCP 和能力包仅可由管理员配置。')
          }
        }
        if (!canAccessBot(authResult, botId)) return sendError(res, 404, 'edge/not-found', 'Bot not found.')
        const data = await backend.setBotCapability(botId, body)
        return sendJson(res, 200, attachEdgeGrants(data, authResult, botId))
      }

      const memMatch = /^\/v1\/bots\/([^/]+)\/memory$/.exec(pathname)
      if (memMatch) {
        const botId = decodeURIComponent(memMatch[1])
        if (!canAccessBot(authResult, botId)) return sendError(res, 404, 'edge/not-found', 'Bot not found.')
        if (method === 'GET') {
          if (typeof backend.listBotMemory !== 'function') {
            return sendError(res, 501, 'edge/not-supported', 'Bot memory is not available on this backend.')
          }
          const data = await backend.listBotMemory(botId)
          return sendJson(res, 200, data)
        }
        if (method === 'POST') {
          if (!backend.getHostState()?.writable) {
            return sendError(res, 503, 'edge/host-read-only', 'Host is currently read-only.')
          }
          if (typeof backend.mutateBotMemory !== 'function') {
            return sendError(res, 501, 'edge/not-supported', 'Bot memory editing is not available on this backend.')
          }
          const body = await readJsonBody(req)
          const data = await backend.mutateBotMemory(botId, body)
          return sendJson(res, 200, data)
        }
        return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
      }

      const schedMatch = /^\/v1\/bots\/([^/]+)\/schedules$/.exec(pathname)
      if (schedMatch) {
        const botId = decodeURIComponent(schedMatch[1])
        if (!canAccessBot(authResult, botId)) return sendError(res, 404, 'edge/not-found', 'Bot not found.')
        if (method === 'GET') {
          if (typeof backend.listBotSchedules !== 'function') {
            return sendError(res, 501, 'edge/not-supported', 'Bot schedules are not available on this backend.')
          }
          const data = await backend.listBotSchedules(botId)
          return sendJson(res, 200, data)
        }
        if (method === 'POST') {
          if (!backend.getHostState()?.writable) {
            return sendError(res, 503, 'edge/host-read-only', 'Host is currently read-only.')
          }
          if (typeof backend.mutateBotSchedule !== 'function') {
            return sendError(res, 501, 'edge/not-supported', 'Bot schedule management is not available on this backend.')
          }
          const body = await readJsonBody(req)
          const data = await backend.mutateBotSchedule(botId, body)
          return sendJson(res, 200, data)
        }
        return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
      }

      const newPartMatch = /^\/v1\/bots\/([^/]+)\/new-part$/.exec(pathname)
      if (newPartMatch) {
        if (method !== 'POST') return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
        if (!backend.getHostState()?.writable) {
          return sendError(res, 503, 'edge/host-read-only', 'Host is currently read-only.')
        }
        const botId = decodeURIComponent(newPartMatch[1])
        if (!canAccessBot(authResult, botId)) return sendError(res, 404, 'edge/not-found', 'Bot not found.')
        if (typeof backend.startNewPart !== 'function') {
          return sendError(res, 501, 'edge/not-supported', 'Starting a new conversation part is not available on this backend.')
        }
        const data = await backend.startNewPart(botId)
        return sendJson(res, 200, data)
      }

      // 7. GET/PUT /v1/push/target
      if (pathname === '/v1/push/target') {
        if (method === 'GET') {
          const target = store.getPushTarget(userId)
          const parsedFeishu = target?.driver === 'feishu' ? parseFeishuRecipient(target.endpointUrl) : null
          return sendJson(res, 200, {
            configured: Boolean(target),
            feishuConfigured: Boolean(feishuCfg),
            feishuOpenId: authResult.user.feishuOpenId ?? null,
            driver: target?.driver ?? null,
            receiveId: parsedFeishu?.receiveId ?? null,
            receiveIdType: parsedFeishu?.receiveIdType ?? null,
            endpointConfigured: Boolean(target?.endpointUrl),
            privacyMode: target?.privacyMode ?? (feishuCfg ? 'minimal' : 'preview'),
            shortcutName: target?.shortcutName ?? '看Bot结果',
            webBaseUrl: target?.webBaseUrl ?? null,
            hasSecret: Boolean(target?.secret),
            enabled: target ? Boolean(target.enabled) : false,
          })
        }
        if (method !== 'PUT') return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
        const body = await readJsonBody(req)
        const existingTarget = store.getPushTarget(userId)
        const rawDriver = body.driver === undefined || body.driver === null || body.driver === ''
          ? 'bark'
          : String(body.driver).trim().toLowerCase()
        if (!ALLOWED_PUSH_DRIVERS.has(rawDriver)) {
          return sendError(res, 400, 'edge/invalid-push-driver', 'Unsupported push driver.')
        }
        const driver = rawDriver
        let webBaseUrl = null
        if (typeof body.webBaseUrl === 'string' && body.webBaseUrl.trim() !== '') {
          const candidate = body.webBaseUrl.trim().replace(/\/+$/, '')
          if (!isAllowedPushUrl(candidate, { allowInsecureLoopback: allowInsecureLoopbackPush })) {
            return sendError(res, 400, 'edge/invalid-push-url', 'webBaseUrl must use HTTPS.')
          }
          webBaseUrl = candidate
        }
        const enabled = body.enabled !== false

        if (driver === 'feishu') {
          if (!feishuCfg) {
            return sendError(res, 400, 'edge/feishu-not-configured', 'Feishu push is not configured on this gateway.')
          }
          const rawRecipient = body.openId
            ?? body.receiveId
            ?? body.endpointUrl
            ?? body.url
            ?? (existingTarget?.driver === 'feishu' ? existingTarget.endpointUrl : null)
            ?? authResult.user.feishuOpenId
            ?? ''
          const recipient = parseFeishuRecipient(String(rawRecipient), body.receiveIdType)
          if (!recipient) {
            return sendError(res, 400, 'edge/invalid-feishu-recipient', 'Invalid Feishu recipient (expected open_id/chat_id/union_id/user_id or feishu:// URI).')
          }
          const resolvedWebBaseUrl = webBaseUrl ?? existingTarget?.webBaseUrl ?? feishuCfg.webBaseUrl ?? null
          const privacyMode = body.privacyMode === 'preview' ? 'preview' : 'minimal'
          store.setPushTarget({
            userId,
            driver: 'feishu',
            endpointUrl: recipient.endpointUrl,
            privacyMode,
            secret: null,
            shortcutName: '看Bot结果',
            webBaseUrl: resolvedWebBaseUrl,
            enabled,
          })
          let testSent = null
          if (body.test === true) {
            const testRes = await pushDispatcher.sendTestPush(userId)
            testSent = testRes.ok === true
          }
          return sendJson(res, 200, {
            ok: true,
            driver: 'feishu',
            receiveId: recipient.receiveId,
            receiveIdType: recipient.receiveIdType,
            privacyMode,
            webBaseUrl: resolvedWebBaseUrl,
            enabled,
            ...(testSent !== null ? { testSent } : {}),
          })
        }

        const endpointUrl = String(body.endpointUrl ?? body.url ?? '').trim()
        if (!isAllowedPushUrl(endpointUrl, { allowInsecureLoopback: allowInsecureLoopbackPush })) {
          return sendError(res, 400, 'edge/invalid-push-url', 'Push endpoint URL must use HTTPS.')
        }
        const privacyMode = body.privacyMode === 'minimal' ? 'minimal' : 'preview'
        const secret = typeof body.secret === 'string' && body.secret !== '' ? body.secret : null
        if (driver === 'bark' && secret !== null) {
          const byteLen = Buffer.byteLength(secret, 'utf8')
          if (byteLen !== 16 && byteLen !== 32) {
            return sendError(res, 400, 'edge/invalid-push-secret', 'Bark AES secret must be 16 or 32 bytes.')
          }
        }
        const shortcutName = typeof body.shortcutName === 'string' && body.shortcutName.trim() !== ''
          ? body.shortcutName.trim().slice(0, 64)
          : '看Bot结果'
        store.setPushTarget({
          userId,
          driver,
          endpointUrl,
          privacyMode,
          secret,
          shortcutName,
          webBaseUrl,
          enabled,
        })
        let testSent = null
        if (body.test === true) {
          const testRes = await pushDispatcher.sendTestPush(userId)
          testSent = testRes.ok === true
        }
        return sendJson(res, 200, {
          ok: true,
          driver,
          privacyMode,
          webBaseUrl,
          enabled,
          ...(testSent !== null ? { testSent } : {}),
        })
      }

      return sendError(res, 404, 'edge/not-found', 'Not found.')
    } catch (error) {
      let status = Number.isInteger(error?.status) ? error.status : 0
      const code = typeof error?.code === 'string' ? error.code : 'edge/internal'
      if (!status) {
        if (code === 'bot/invalid') status = 400
        else if (code === 'bot/not-found') status = 404
        else if (code === 'bot/refused') status = 403
        else if (code === 'bot/read-only') status = 503
        else status = 500
      }
      const message = status >= 500 && !error?.status ? 'Internal gateway error.' : (error?.message ?? 'Error')
      return sendError(res, status, code, message)
    }
  }
}
