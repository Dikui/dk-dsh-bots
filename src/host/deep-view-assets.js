// Serves the lazy Deep View rich component bundle (`assets/deep-view-rich.js`)
// and the static sandboxed HTML frame document (`api/bot/deep-view-html-frame.html`),
// so on-demand Flow/Math/Map views and sandboxed `deepui-html` / `{ type: 'html' }`
// cards work offline under strict parent `script-src 'self'` CSP.
// When the optional `dk-dsh-deep-view` (`deepView`) service is mounted, reuses its
// route builders and skips duplicate registrations when routes match.
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { INLINE_SELF_CONTAINED_CSP_POLICY } from '../deep-view/react/canvas/bootstrap.js'
import { createStaticStreamingHtmlDocument } from '../deep-view/react/canvas/stream-bootstrap.js'
import { serviceOf } from './services.js'

export const DEEP_VIEW_RICH_ROUTE = 'api/bot/deep-view-rich.js'
export const DEEP_VIEW_RICH_FILE = new URL('../../assets/deep-view-rich.js', import.meta.url)
export const DEEP_VIEW_HTML_FRAME_ROUTE = 'api/bot/deep-view-html-frame.html'

function deepViewServesRoute(deepView, kind, route) {
  if (!deepView || deepView.config?.registerRoutes === false) return false
  const target = route.startsWith('/') ? route : `/${route}`
  return deepView.routes?.[kind] === target
}

function delegatedRouteLookup(ctx, builderKey, routePath) {
  const cache = new WeakMap()
  return () => {
    const deepView = ctx ? serviceOf(ctx, 'deepView') : undefined
    const build = deepView?.[builderKey]
    if (typeof build !== 'function') return undefined
    let route = cache.get(deepView)
    if (route === undefined) {
      route = build({ path: routePath })
      cache.set(deepView, route)
    }
    return route
  }
}

export function createDeepViewRichRoute(fileUrl = DEEP_VIEW_RICH_FILE, { ctx } = {}) {
  const routePath = `/${DEEP_VIEW_RICH_ROUTE}`
  const delegated = fileUrl === DEEP_VIEW_RICH_FILE ? delegatedRouteLookup(ctx, 'createDeepViewRichRoute', routePath) : undefined
  const localFetch = async (request) => {
    let info
    try { info = await stat(fileUrl) } catch { return new Response('Not found', { status: 404 }) }
    // The URL stays the same when an update rebuilds the asset, so the browser checks
    // the tag on each load instead of keeping a stale copy for a fixed time.
    const etag = `"${info.size.toString(36)}-${Math.trunc(info.mtimeMs).toString(36)}"`
    const headers = { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache', etag }
    if (request?.headers?.get('if-none-match') === etag) return new Response(null, { status: 304, headers })
    return new Response(await readFile(fileUrl), { status: 200, headers })
  }
  return {
    path: routePath,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const upstream = delegated?.()
      if (typeof upstream?.fetch === 'function') return upstream.fetch(request)
      return localFetch(request)
    },
  }
}

let cachedHtmlFrame = null
function staticHtmlFramePayload() {
  if (cachedHtmlFrame) return cachedHtmlFrame
  const body = createStaticStreamingHtmlDocument()
  const etag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 16)}"`
  cachedHtmlFrame = { body, etag }
  return cachedHtmlFrame
}

export function createDeepViewHtmlFrameRoute({ ctx } = {}) {
  const routePath = `/${DEEP_VIEW_HTML_FRAME_ROUTE}`
  const delegated = delegatedRouteLookup(ctx, 'createDeepViewHtmlFrameRoute', routePath)
  const localFetch = async (request) => {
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
  }
  return {
    path: routePath,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const upstream = delegated?.()
      if (typeof upstream?.fetch === 'function') return upstream.fetch(request)
      return localFetch(request)
    },
  }
}

export function install(rt) {
  const { ctx } = rt
  const deepView = serviceOf(ctx, 'deepView')
  if (!deepViewServesRoute(deepView, 'rich', DEEP_VIEW_RICH_ROUTE)) {
    ctx.effect(() => ctx.connection.fetch.register(createDeepViewRichRoute(DEEP_VIEW_RICH_FILE, { ctx })), 'ds-bot: deep-view rich asset route')
  }
  if (!deepViewServesRoute(deepView, 'htmlFrame', DEEP_VIEW_HTML_FRAME_ROUTE)) {
    ctx.effect(() => ctx.connection.fetch.register(createDeepViewHtmlFrameRoute({ ctx })), 'ds-bot: deep-view html frame route')
  }
}
