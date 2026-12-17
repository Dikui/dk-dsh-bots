// Serves the lazy Deep View rich component bundle (`assets/deep-view-rich.js`)
// and the static sandboxed HTML frame document (`api/deep-view/deep-view-html-frame.html`),
// so on-demand Flow/Math/Map views and sandboxed `deepui-html` / `{ type: 'html' }`
// cards work offline under strict parent `script-src 'self'` CSP.
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { INLINE_SELF_CONTAINED_CSP_POLICY } from './react/canvas/bootstrap.js'
import { createStaticStreamingHtmlDocument } from './react/canvas/stream-bootstrap.js'

export const DEEP_VIEW_RICH_ROUTE = 'api/deep-view/deep-view-rich.js'
export const DEEP_VIEW_HTML_FRAME_ROUTE = 'api/deep-view/deep-view-html-frame.html'
export const DEEP_VIEW_RICH_FILE = new URL('../assets/deep-view-rich.js', import.meta.url)

export { INLINE_SELF_CONTAINED_CSP_POLICY }

function normalizeRoutePath(route, fallback) {
  const raw = typeof route === 'string' && route.trim() !== '' ? route.trim() : fallback
  return raw.startsWith('/') ? raw : `/${raw}`
}

function serviceOf(ctx, name) {
  if (ctx === null || typeof ctx !== 'object') return undefined
  try {
    const found = ctx.get?.(name)
    if (found !== undefined) return found
  } catch { /* context may reject get() */ }
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

export function createDeepViewRichRoute(fileUrlOrOptions = DEEP_VIEW_RICH_FILE) {
  const isOptions = fileUrlOrOptions !== null
    && typeof fileUrlOrOptions === 'object'
    && !(fileUrlOrOptions instanceof URL)
  const fileUrl = isOptions ? (fileUrlOrOptions.fileUrl ?? DEEP_VIEW_RICH_FILE) : fileUrlOrOptions
  const path = normalizeRoutePath(
    isOptions ? (fileUrlOrOptions.path ?? fileUrlOrOptions.route) : undefined,
    DEEP_VIEW_RICH_ROUTE,
  )
  return {
    path,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let info
      try { info = await stat(fileUrl) } catch { return new Response('Not found', { status: 404 }) }
      // The URL stays the same when an update rebuilds the asset, so the browser checks
      // the tag on each load instead of keeping a stale copy for a fixed time.
      const etag = `"${info.size.toString(36)}-${Math.trunc(info.mtimeMs).toString(36)}"`
      const headers = { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache', etag }
      if (request?.headers?.get('if-none-match') === etag) return new Response(null, { status: 304, headers })
      return new Response(await readFile(fileUrl), { status: 200, headers })
    },
  }
}

let cachedHtmlFrame = null
export function staticHtmlFramePayload() {
  if (cachedHtmlFrame) return cachedHtmlFrame
  const body = createStaticStreamingHtmlDocument()
  const etag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 16)}"`
  cachedHtmlFrame = { body, etag }
  return cachedHtmlFrame
}

export function getStaticHtmlFrameDocument() {
  return staticHtmlFramePayload().body
}

export function createDeepViewHtmlFrameRoute(options) {
  const isOptions = options !== null && typeof options === 'object'
  const path = normalizeRoutePath(
    typeof options === 'string' ? options : isOptions ? (options.path ?? options.route) : undefined,
    DEEP_VIEW_HTML_FRAME_ROUTE,
  )
  return {
    path,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const { body, etag } = staticHtmlFramePayload()
      const headers = {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': INLINE_SELF_CONTAINED_CSP_POLICY,
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-cache',
        etag,
      }
      if (request?.headers?.get('if-none-match') === etag) return new Response(null, { status: 304, headers })
      return new Response(body, { status: 200, headers })
    },
  }
}

export function installDeepViewAssets(ctx, options = {}) {
  const connection = serviceOf(ctx, 'connection')
  if (typeof connection?.fetch?.register !== 'function') return () => {}
  const registerRoute = (route, label) => {
    if (typeof ctx?.effect === 'function') {
      const disposer = ctx.effect(() => connection.fetch.register(route), label)
      return typeof disposer === 'function' ? disposer : undefined
    }
    return connection.fetch.register(route)
  }
  const disposeRich = registerRoute(
    createDeepViewRichRoute({ fileUrl: options.fileUrl, route: options.richRoute }),
    'dk-dsh-deep-view: rich asset route',
  )
  const disposeHtml = registerRoute(
    createDeepViewHtmlFrameRoute({ route: options.htmlFrameRoute }),
    'dk-dsh-deep-view: html frame route',
  )
  return async () => {
    await Promise.allSettled([
      typeof disposeRich === 'function' ? disposeRich() : undefined,
      typeof disposeHtml === 'function' ? disposeHtml() : undefined,
    ])
  }
}

export function install(ctxOrRt, options = {}) {
  const ctx = ctxOrRt?.ctx ?? ctxOrRt
  return installDeepViewAssets(ctx, options)
}
