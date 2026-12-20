// Stateless REST router for Phase 1 pure interaction (7 `/v1/*` endpoints) plus
// read-only static mobile Web (PWA) shell routes served from a strict allowlist.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { isAllowedPushUrl, normalizeFeishuConfig, parseFeishuRecipient } from './push.js'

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
  ['/', { file: 'index.html', contentType: 'text/html; charset=utf-8', cacheControl: 'no-cache', isHtml: true }],
  ['/index.html', { file: 'index.html', contentType: 'text/html; charset=utf-8', cacheControl: 'no-cache', isHtml: true }],
  ['/manifest.webmanifest', { file: 'manifest.webmanifest', contentType: 'application/manifest+json; charset=utf-8', cacheControl: 'no-cache', isHtml: false }],
  ['/icon.svg', { file: 'icon.svg', contentType: 'image/svg+xml; charset=utf-8', cacheControl: 'public, max-age=3600', isHtml: false }],
  ['/styles.css', { file: 'styles.css', contentType: 'text/css; charset=utf-8', cacheControl: 'no-cache', isHtml: false }],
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
  webDir = DEFAULT_WEB_DIR,
}) {
  const assetCache = new Map()
  const feishuCfg = normalizeFeishuConfig(feishu)
  const pwaCsp = buildPwaCsp(Boolean(feishuCfg))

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
        return serveStatic(res, method, staticEntry)
      }

      // 1. GET /v1/health (unauthenticated minimal probe)
      if (pathname === '/v1/health') {
        if (method !== 'GET') return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
        const hostState = backend.getHostState()
        return sendJson(res, 200, { ok: true, writable: Boolean(hostState?.writable) })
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
      userId = authResult.user.id
      tokenId = authResult.token.id
      ip = authResult.ip

      const rateResult = auth.checkRateLimit(authResult.user)
      if (!rateResult.ok) {
        return sendError(res, rateResult.status, rateResult.code, rateResult.message, { 'retry-after': String(rateResult.retryAfter) })
      }

      // 2. GET /v1/sync
      if (pathname === '/v1/sync') {
        if (method !== 'GET') return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
        const hostState = backend.getHostState()
        const granted = new Set(store.listGrantedBotIds(userId))
        const allBots = await backend.listBots()
        const bots = allBots
          .filter(bot => granted.has(bot.id))
          .map(bot => ({
            id: bot.id,
            name: bot.name,
            role: typeof bot.role === 'string' ? bot.role : '',
            color: typeof bot.color === 'string' ? bot.color : null,
            avatarShape: typeof bot.avatarShape === 'string' ? bot.avatarShape : null,
            running: Boolean(bot.running),
            lastPreview: bot.lastPreview ?? '',
            cursor: bot.cursor ?? null,
          }))
        return sendJson(res, 200, {
          user: { id: authResult.user.id, name: authResult.user.name },
          writable: Boolean(hostState?.writable),
          revision: hostState?.revision ?? 0,
          bots,
        })
      }

      // 3. POST /v1/bots/:botId/turns
      const turnMatch = /^\/v1\/bots\/([^/]+)\/turns$/.exec(pathname)
      if (turnMatch) {
        if (method !== 'POST') return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
        if (!backend.getHostState()?.writable) {
          return sendError(res, 503, 'edge/host-read-only', 'Host is currently read-only.')
        }
        const botId = decodeURIComponent(turnMatch[1])
        if (!store.hasGrant(userId, botId)) return sendError(res, 404, 'edge/not-found', 'Bot not found.')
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
        if (!store.hasGrant(userId, botId)) return sendError(res, 404, 'edge/not-found', 'Bot not found.')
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

      // 7. PUT /v1/push/target
      if (pathname === '/v1/push/target') {
        if (method !== 'PUT') return sendError(res, 405, 'edge/method-not-allowed', 'Method not allowed.')
        const body = await readJsonBody(req)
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
          const rawRecipient = body.openId ?? body.receiveId ?? body.endpointUrl ?? body.url ?? ''
          const recipient = parseFeishuRecipient(String(rawRecipient), body.receiveIdType)
          if (!recipient) {
            return sendError(res, 400, 'edge/invalid-feishu-recipient', 'Invalid Feishu recipient (expected open_id/chat_id/union_id/user_id or feishu:// URI).')
          }
          const privacyMode = body.privacyMode === 'preview' ? 'preview' : 'minimal'
          store.setPushTarget({
            userId,
            driver: 'feishu',
            endpointUrl: recipient.endpointUrl,
            privacyMode,
            secret: null,
            shortcutName: '看Bot结果',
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
            driver: 'feishu',
            receiveId: recipient.receiveId,
            receiveIdType: recipient.receiveIdType,
            privacyMode,
            webBaseUrl,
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
        else if (code === 'bot/read-only') status = 503
        else status = 500
      }
      const message = status >= 500 && !error?.status ? 'Internal gateway error.' : (error?.message ?? 'Error')
      return sendError(res, status, code, message)
    }
  }
}
