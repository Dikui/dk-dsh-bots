// Pure Remote MCP route table built from an EMPTY map.
// Registers ONLY:
//   - GET  /v1/health (unauthenticated)
//   - POST /mcp       (Bearer token ONLY, stateless MCP 2025-11-25 JSON)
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
  isWritable = () => true,
  getPublicBaseUrl = () => null,
  allowedOrigins = [],
  trustedProxy = false,
}) {
  // Start from an explicitly empty route table and register strictly two endpoints.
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
          const extra = authRes.retryAfter ? { 'retry-after': String(authRes.retryAfter) } : {}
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
      const entry = routes.get(pathname)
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
