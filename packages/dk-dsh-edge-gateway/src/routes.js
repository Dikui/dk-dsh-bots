// Remote MCP + optional MCP OAuth 2.1 route table built from an EMPTY map.
// Registers ONLY:
//   - GET  /v1/health (unauthenticated)
//   - POST /mcp       (Bearer token ONLY, stateless MCP 2025-11-25 JSON)
// And when `oauth` is provided:
//   - GET  /.well-known/oauth-protected-resource
//   - GET  /.well-known/oauth-protected-resource/mcp
//   - GET  /.well-known/oauth-authorization-server
//   - POST /oauth/register
//   - GET  /oauth/authorize, POST /oauth/authorize
//   - POST /oauth/status
//   - POST /oauth/token
// All other paths and methods return 404/405.
import { clientIpOf, validateMcpOrigin } from './auth.js'

const BASE_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    ...BASE_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...extraHeaders,
  })
  res.end(payload)
}

export function createEdgeRequestHandler({
  store,
  auth,
  mcp,
  oauth = null,
  attachments = null,
  isWritable = () => true,
  getPublicBaseUrl = () => null,
  allowedOrigins = [],
  trustedProxy = false,
}) {
  // Start from an explicitly empty route table and register strictly allowed endpoints.
  const routes = new Map()

  routes.set('/v1/health', {
    methods: new Map([
      ['GET', async (_req, res) => {
        const writable = Boolean(isWritable())
        sendJson(res, 200, { ok: true, writable })
        return { status: 200, userId: null, tokenId: null }
      }],
    ]),
  })

  routes.set('/mcp', {
    methods: new Map([
      ['POST', async (req, res, url) => {
        if (!isWritable()) {
          sendJson(res, 503, { ok: false, error: 'edge/lease-lost', message: 'Gateway write lease is unavailable.' })
          return { status: 503, userId: null, tokenId: null }
        }
        const originCheck = validateMcpOrigin(req, {
          publicBaseUrl: getPublicBaseUrl(),
          allowedOrigins,
        })
        if (!originCheck.ok) {
          sendJson(res, originCheck.status, { ok: false, error: originCheck.code, message: originCheck.message })
          return { status: originCheck.status, userId: null, tokenId: null }
        }
        const authRes = auth.authenticate(req, url)
        if (!authRes.ok) {
          const extra = {
            ...(authRes.retryAfter ? { 'retry-after': String(authRes.retryAfter) } : {}),
            ...(authRes.status === 401 && oauth?.wwwAuthenticateHeader
              ? { 'www-authenticate': oauth.wwwAuthenticateHeader(req) }
              : {}),
          }
          sendJson(res, authRes.status, { ok: false, error: authRes.code, message: authRes.message }, extra)
          return { status: authRes.status, userId: null, tokenId: null }
        }
        const rateRes = auth.checkRateLimit(authRes.user)
        if (!rateRes.ok) {
          sendJson(
            res,
            rateRes.status,
            { ok: false, error: rateRes.code, message: rateRes.message },
            { 'retry-after': String(rateRes.retryAfter) },
          )
          return { status: rateRes.status, userId: authRes.user.id, tokenId: authRes.token.id }
        }
        const status = await mcp(req, res, { auth: authRes })
        return { status: status ?? res.statusCode ?? 200, userId: authRes.user.id, tokenId: authRes.token.id }
      }],
    ]),
  })

  const wrapAuthedTransfer = (handler, { purpose = null, targetId = null, allowTicket = false } = {}) => async (req, res, url) => {
    if (!isWritable()) {
      sendJson(res, 503, { ok: false, error: 'edge/lease-lost', message: 'Gateway write lease is unavailable.' })
      return { status: 503, userId: null, tokenId: null }
    }
    const originCheck = validateMcpOrigin(req, {
      publicBaseUrl: getPublicBaseUrl(),
      allowedOrigins,
    })
    if (!originCheck.ok) {
      sendJson(res, originCheck.status, { ok: false, error: originCheck.code, message: originCheck.message })
      return { status: originCheck.status, userId: null, tokenId: null }
    }
    const authRes = allowTicket && attachments?.authenticateTransfer
      ? attachments.authenticateTransfer(req, url, { purpose, targetId })
      : auth.authenticate(req, url)
    if (!authRes.ok) {
      const extra = {
        ...(authRes.retryAfter ? { 'retry-after': String(authRes.retryAfter) } : {}),
        ...(authRes.status === 401 && oauth?.wwwAuthenticateHeader
          ? { 'www-authenticate': oauth.wwwAuthenticateHeader(req) }
          : {}),
      }
      sendJson(res, authRes.status, { ok: false, error: authRes.code, message: authRes.message }, extra)
      return { status: authRes.status, userId: null, tokenId: null }
    }
    const rateRes = auth.checkRateLimit(authRes.user)
    if (!rateRes.ok) {
      sendJson(
        res,
        rateRes.status,
        { ok: false, error: rateRes.code, message: rateRes.message },
        { 'retry-after': String(rateRes.retryAfter) },
      )
      return { status: rateRes.status, userId: authRes.user.id, tokenId: authRes.token?.id ?? null }
    }
    const status = await handler(req, res, url, authRes)
    return { status: status ?? res.statusCode ?? 200, userId: authRes.user.id, tokenId: authRes.token?.id ?? null }
  }

  if (attachments) {
    routes.set('/v1/uploads', {
      methods: new Map([
        ['POST', wrapAuthedTransfer((req, res, url, authCtx) => attachments.handleDirectUpload(req, res, url, authCtx))],
      ]),
    })
    routes.set('/v1/uploads/init', {
      methods: new Map([
        ['POST', wrapAuthedTransfer((req, res, url, authCtx) => attachments.handleInitUpload(req, res, url, authCtx))],
      ]),
    })
  }

  const UPLOAD_ITEM_RE = /^\/v1\/uploads\/(upl_[a-f0-9]{16,32})$/
  const UPLOAD_CHUNKS_RE = /^\/v1\/uploads\/(upl_[a-f0-9]{16,32})\/chunks$/
  const UPLOAD_COMPLETE_RE = /^\/v1\/uploads\/(upl_[a-f0-9]{16,32})\/complete$/
  const FILE_ITEM_RE = /^\/v1\/files\/(fil_[a-f0-9]{16,32})$/

  const matchDynamicRoute = (pathname) => {
    if (!attachments) return null
    let m = UPLOAD_ITEM_RE.exec(pathname)
    if (m) {
      const uploadId = m[1]
      return {
        methods: new Map([
          ['PUT', wrapAuthedTransfer(
            (req, res, url, authCtx) => attachments.handlePutUpload(req, res, url, authCtx, uploadId),
            { purpose: 'upload', targetId: uploadId, allowTicket: true },
          )],
          ['DELETE', wrapAuthedTransfer(
            (req, res, url, authCtx) => attachments.handleDeleteUpload(req, res, url, authCtx, uploadId),
            { purpose: 'upload', targetId: uploadId, allowTicket: true },
          )],
        ]),
      }
    }
    m = UPLOAD_CHUNKS_RE.exec(pathname)
    if (m) {
      const uploadId = m[1]
      return {
        methods: new Map([
          ['PUT', wrapAuthedTransfer(
            (req, res, url, authCtx) => attachments.handleUploadChunk(req, res, url, authCtx, uploadId),
            { purpose: 'upload', targetId: uploadId, allowTicket: true },
          )],
        ]),
      }
    }
    m = UPLOAD_COMPLETE_RE.exec(pathname)
    if (m) {
      const uploadId = m[1]
      return {
        methods: new Map([
          ['POST', wrapAuthedTransfer(
            (req, res, url, authCtx) => attachments.handleCompleteUpload(req, res, url, authCtx, uploadId),
            { purpose: 'upload', targetId: uploadId, allowTicket: true },
          )],
        ]),
      }
    }
    m = FILE_ITEM_RE.exec(pathname)
    if (m) {
      const fileId = m[1]
      return {
        methods: new Map([
          ['GET', wrapAuthedTransfer(
            (req, res, url, authCtx) => attachments.handleDownloadFile(req, res, url, authCtx, fileId),
            { purpose: 'download', targetId: fileId, allowTicket: true },
          )],
        ]),
      }
    }
    return null
  }

  if (oauth) {
    const requireWritable = (res) => {
      if (isWritable()) return true
      sendJson(res, 503, { error: 'temporarily_unavailable', error_description: 'Gateway write lease is unavailable.' })
      return false
    }
    const wrapOAuth = (fn, { write = false } = {}) => async (req, res, url) => {
      if (write && !requireWritable(res)) return { status: 503, userId: null, tokenId: null }
      const status = await fn(req, res, url)
      return { status: status ?? res.statusCode ?? 200, userId: null, tokenId: null }
    }
    routes.set('/.well-known/oauth-protected-resource', {
      methods: new Map([['GET', wrapOAuth(oauth.protectedResourceMetadata)]]),
    })
    routes.set('/.well-known/oauth-protected-resource/mcp', {
      methods: new Map([['GET', wrapOAuth(oauth.protectedResourceMetadata)]]),
    })
    routes.set('/.well-known/oauth-authorization-server', {
      methods: new Map([['GET', wrapOAuth(oauth.authorizationServerMetadata)]]),
    })
    routes.set('/oauth/register', {
      methods: new Map([['POST', wrapOAuth(oauth.registerClient, { write: true })]]),
    })
    routes.set('/oauth/authorize', {
      methods: new Map([
        ['GET', wrapOAuth(oauth.authorizeGet)],
        ['POST', wrapOAuth(oauth.authorizePost, { write: true })],
      ]),
    })
    routes.set('/oauth/status', {
      methods: new Map([['POST', wrapOAuth(oauth.pollStatus, { write: true })]]),
    })
    routes.set('/oauth/token', {
      methods: new Map([['POST', wrapOAuth(oauth.tokenExchange, { write: true })]]),
    })
    if (typeof oauth.deviceAuthorize === 'function') {
      routes.set('/oauth/device', {
        methods: new Map([['POST', wrapOAuth(oauth.deviceAuthorize, { write: true })]]),
      })
    }
    if (typeof oauth.devicePoll === 'function') {
      routes.set('/oauth/device/poll', {
        methods: new Map([['POST', wrapOAuth(oauth.devicePoll, { write: true })]]),
      })
    }
  }

  return async function handleRequest(req, res) {
    const startMs = Date.now()
    const method = String(req.method || 'GET').toUpperCase()
    const rawUrl = String(req.url || '/')
    let url
    try {
      url = new URL(rawUrl, 'http://127.0.0.1')
    } catch {
      sendJson(res, 400, { ok: false, error: 'edge/bad-request', message: 'Malformed request URL.' })
      return
    }
    const pathname = url.pathname
    const ip = clientIpOf(req, { trustedProxy })

    let status = 404
    let userId = null
    let tokenId = null
    try {
      const entry = routes.get(pathname) ?? matchDynamicRoute(pathname)
      if (!entry) {
        sendJson(res, 404, { ok: false, error: 'edge/not-found', message: 'Not found.' })
        status = 404
      } else {
        const handler = entry.methods.get(method)
        if (!handler) {
          const allow = [...entry.methods.keys()].join(', ')
          sendJson(res, 405, { ok: false, error: 'edge/method-not-allowed', message: `Method ${method} is not allowed.` }, { allow })
          status = 405
        } else {
          const result = await handler(req, res, url)
          status = result?.status ?? res.statusCode ?? 200
          userId = result?.userId ?? null
          tokenId = result?.tokenId ?? null
        }
      }
    } catch (err) {
      if (!res.headersSent) {
        const code = err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only' ? 503 : (Number.isInteger(err?.status) ? err.status : 500)
        sendJson(res, code, {
          ok: false,
          error: err?.code ?? 'edge/internal-error',
          message: code === 500 ? 'Internal gateway error.' : (err?.message ?? 'Request failed.'),
        })
        status = code
      } else if (!res.writableEnded) {
        res.end()
      }
    } finally {
      try {
        if (!store.isClosed?.()) {
          // Record pathname only — never persist query strings or Authorization headers.
          store.recordAudit({ userId, tokenId, ip, method, path: pathname, status, durationMs: Date.now() - startMs })
        }
      } catch { /* ignore audit write errors during shutdown */ }
    }
  }
}
