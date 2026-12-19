import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import {
  DEEP_VIEW_HTML_FRAME_ROUTE,
  DEEP_VIEW_RICH_FILE,
  DEEP_VIEW_RICH_ROUTE,
  INLINE_SELF_CONTAINED_CSP_POLICY,
  createDeepViewHtmlFrameRoute,
  createDeepViewRichRoute,
  installDeepViewAssets,
} from '../src/assets.js'
import { bundleDeepViewRich } from '../scripts/build-rich.mjs'

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))

function mockReact() {
  const h = (type, props, ...children) => ({ type, props: { ...props, children } })
  const react = {
    Component: class {},
    Fragment: Symbol('Fragment'),
    createElement: h,
    forwardRef: fn => fn,
    memo: fn => fn,
    createContext: (initial) => {
      const ctx = { value: initial }
      ctx.Provider = ({ value, children }) => {
        ctx.value = value
        return children
      }
      return ctx
    },
    useContext: ctx => ctx.value,
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useRef: current => ({ current }),
    useMemo: make => make(),
    useCallback: fn => fn,
    useEffect() {},
    useLayoutEffect() {},
    useId: () => 'dv-id',
    useSyncExternalStore: (_sub, snap) => snap(),
  }
  const reactDom = { createPortal: node => node, flushSync: fn => fn() }
  return { react, reactDom }
}

test('assets/deep-view-rich.js is fresh and exports FlowView, MathView, MapView in VM', async () => {
  const built = await bundleDeepViewRich()
  const committed = readFileSync(DEEP_VIEW_RICH_FILE, 'utf8').replace(/\r\n/g, '\n')
  assert.equal(committed, built, 'assets/deep-view-rich.js is stale: run `npm run build`')
  assert.doesNotMatch(committed, /\.deps-cache/)

  const { react, reactDom } = mockReact()
  const jsx = (type, props, key) => react.createElement(type, key !== undefined ? { ...props, key } : props)
  const jsxRuntime = { Fragment: react.Fragment, jsx, jsxs: jsx, jsxDEV: jsx }

  const sandbox = {
    globalThis: null,
    self: null,
    window: null,
    navigator: { userAgent: '' },
    document: { createElement: () => ({ style: {} }) },
    URL,
    Math,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Symbol,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Promise,
    RegExp,
    Date,
    JSON,
    Error,
    TypeError,
    RangeError,
    Float32Array,
    Float64Array,
    Int32Array,
    Uint8Array,
    Uint16Array,
    Uint32Array,
    ArrayBuffer,
    DataView,
    console,
    setTimeout,
    clearTimeout,
  }
  sandbox.globalThis = sandbox
  sandbox.self = sandbox
  sandbox.window = sandbox

  runInNewContext(committed, sandbox)
  assert.equal(typeof sandbox.__dkDshDeepViewRich__, 'function')

  const requested = []
  const mod = sandbox.__dkDshDeepViewRich__((id) => {
    requested.push(id)
    if (id === 'react') return react
    if (id === 'react-dom') return reactDom
    if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return jsxRuntime
    throw new Error(`unexpected external module ${id}`)
  })
  assert.equal(typeof mod.FlowView, 'function')
  assert.equal(typeof mod.MathView, 'function')
  assert.equal(typeof mod.MapView, 'function')
  assert.ok(requested.includes('react/jsx-runtime'))
})

test('createDeepViewRichRoute & createDeepViewHtmlFrameRoute enforce strict CSP, ETag 304, and 404 fail-closed', async () => {
  const routes = new Map()
  const disposers = []
  const ctx = {
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    connection: {
      fetch: {
        register: (route) => {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      },
    },
  }
  const disposeAll = installDeepViewAssets(ctx)
  assert.equal(routes.size, 2)

  const richRoute = routes.get(`/${DEEP_VIEW_RICH_ROUTE}`)
  assert.ok(richRoute)
  assert.deepEqual(richRoute.methods, ['GET'])
  const richRes = await richRoute.fetch(new Request(`http://127.0.0.1/${DEEP_VIEW_RICH_ROUTE}`))
  assert.equal(richRes.status, 200)
  assert.equal(richRes.headers.get('content-type'), 'application/javascript; charset=utf-8')
  assert.equal(richRes.headers.get('cache-control'), 'no-cache')
  const richEtag = richRes.headers.get('etag')
  assert.ok(richEtag)
  const rich304 = await richRoute.fetch(new Request(`http://127.0.0.1/${DEEP_VIEW_RICH_ROUTE}`, {
    headers: { 'if-none-match': richEtag },
  }))
  assert.equal(rich304.status, 304)

  const missingRich = createDeepViewRichRoute(new URL('../assets/nonexistent.js', import.meta.url))
  const res404 = await missingRich.fetch(new Request(`http://127.0.0.1/${DEEP_VIEW_RICH_ROUTE}`))
  assert.equal(res404.status, 404)

  const htmlRoute = routes.get(`/${DEEP_VIEW_HTML_FRAME_ROUTE}`)
  assert.ok(htmlRoute)
  assert.deepEqual(htmlRoute.methods, ['GET'])
  const htmlRes = await htmlRoute.fetch(
    new Request(`http://127.0.0.1/${DEEP_VIEW_HTML_FRAME_ROUTE}?inject=<script>alert(1)</script>`),
  )
  assert.equal(htmlRes.status, 200)
  assert.equal(htmlRes.headers.get('content-type'), 'text/html; charset=utf-8')
  assert.equal(htmlRes.headers.get('content-security-policy'), INLINE_SELF_CONTAINED_CSP_POLICY)
  assert.match(INLINE_SELF_CONTAINED_CSP_POLICY, /default-src 'none'/)
  assert.match(INLINE_SELF_CONTAINED_CSP_POLICY, /connect-src 'none'/)
  assert.match(INLINE_SELF_CONTAINED_CSP_POLICY, /object-src 'none'/)
  assert.match(INLINE_SELF_CONTAINED_CSP_POLICY, /frame-src 'none'/)
  assert.doesNotMatch(INLINE_SELF_CONTAINED_CSP_POLICY, /navigate-to/)
  assert.equal(htmlRes.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff')
  const htmlBody = await htmlRes.text()
  assert.doesNotMatch(htmlBody, /alert\(1\)/)
  assert.match(htmlBody, /dvui-inline-html-root/)
  for (const marker of [
    'function makeMemStorage(){',
    "ensureStorage('localStorage');ensureStorage('sessionStorage');",
    'history[fn]=function(state,title,url)',
    'function bumpEpoch(){domEpoch++;runawaySteps=0}',
    'function hasRunningAnimation(){',
    'if(runawaySteps>=3){syncOverflow(true);return;}',
    'function findBodyTag(html){',
    'function extractBodyShell(html){',
    'function syncRootShell(shell){',
    'function scrub(node,final){',
    'function restoreHandlers(){',
    'data-dvui-handlers',
    'html :where(*,*::before,*::after){box-sizing:border-box}',
    'html[data-card-sizing=\\"content\\"]{height:auto;overflow-y:hidden}',
    'html:where([data-card-sizing=\\"content\\"])>:where(body){padding:12px}',
  ]) {
    assert.ok(htmlBody.includes(marker), `html frame route missing hardened marker: ${marker}`)
  }
  const htmlEtag = htmlRes.headers.get('etag')
  assert.ok(htmlEtag)
  const html304 = await htmlRoute.fetch(new Request(`http://127.0.0.1/${DEEP_VIEW_HTML_FRAME_ROUTE}`, {
    headers: { 'if-none-match': htmlEtag },
  }))
  assert.equal(html304.status, 304)

  const customHtmlRoute = createDeepViewHtmlFrameRoute({ route: 'api/custom/frame.html' })
  assert.equal(customHtmlRoute.path, '/api/custom/frame.html')

  await disposeAll()
  assert.equal(routes.size, 0)
})

test('React components (WidgetView, DeepViewFence, DeepViewHtmlFence, HtmlFrame, rich-lazy-plugin) bundle and render cleanly', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: [
        "export { WidgetView, DeepViewFence, DeepViewHtmlFence, HtmlFrame, frameDocument, setDeepViewClientConfig } from './src/react.js'",
        "export { createRichHostRequire, DEEP_VIEW_RICH_ROUTE } from './src/react/rich-lazy-plugin.jsx'",
      ].join('\n'),
      resolveDir: PACKAGE_ROOT,
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
  })

  const { react, reactDom } = mockReact()
  const listeners = new Map()
  let lastHeight = null
  const contentWindow = {}
  let effectFn = null
  const customReact = {
    ...react,
    useState: (init) => {
      const value = typeof init === 'function' ? init() : init
      return [value, (next) => { lastHeight = next }]
    },
    useRef: current => ({ current: current === null ? { contentWindow } : current }),
    useEffect: (fn) => { effectFn = fn },
  }

  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: id => (id === 'react' ? customReact : id === 'react-dom' ? reactDom : {}),
    window: {
      addEventListener: (ev, fn) => listeners.set(ev, fn),
      removeEventListener: ev => listeners.delete(ev),
    },
    document: { body: null, documentElement: null },
    URL,
    TextEncoder,
    Math,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Symbol,
    Map,
    Set,
    RegExp,
    JSON,
    Date,
    Promise,
    Error,
    RangeError,
    TypeError,
    Intl,
    console,
  })

  const {
    WidgetView,
    DeepViewFence,
    DeepViewHtmlFence,
    HtmlFrame,
    frameDocument,
    createRichHostRequire,
    DEEP_VIEW_RICH_ROUTE: lazyRoute,
  } = mod.exports

  assert.equal(lazyRoute, 'api/deep-view/deep-view-rich.js')

  const expand = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node.type === 'function') return expand(node.type(node.props ?? {}))
    return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
  }
  const findAll = (node, pred, out = []) => {
    if (node === null || node === undefined || typeof node !== 'object') return out
    if (Array.isArray(node)) { node.forEach(item => findAll(item, pred, out)); return out }
    if (pred(node)) out.push(node)
    findAll(node.props?.children, pred, out)
    return out
  }

  const fenceTree = expand(DeepViewFence({
    code: 'title = "Board"\nroot = Stack([Badge("OK", "good"), Metric("RPS", 99)])\n',
    streaming: false,
  }))
  assert.ok(findAll(fenceTree, n => n.props?.className === 'dvui-badge').length === 1)
  assert.ok(findAll(fenceTree, n => typeof n.props?.className === 'string' && n.props.className.includes('dv-widget-metric-value')).length === 1)

  const htmlPending = expand(DeepViewHtmlFence({ code: '  ', streaming: true }))
  assert.ok(findAll(htmlPending, n => typeof n.props?.className === 'string' && n.props.className.includes('dvui-fence-pending')).length === 1)

  const widgetTree = expand(WidgetView({ view: { type: 'metric', label: 'Users', value: 42 } }))
  assert.ok(findAll(widgetTree, n => typeof n.props?.className === 'string' && n.props.className.includes('dv-widget-metric')).length >= 1)

  const frameEl = expand(HtmlFrame({ node: { html: '<p>hi</p>', summary: 'demo', height: 99999 } }))
  const iframe = findAll(frameEl, n => n.type === 'iframe')[0]
  assert.ok(iframe)
  assert.equal(iframe.props.style.height, '1600px')
  const nonce = iframe.props['data-dv-nonce']
  effectFn()
  const onMessage = listeners.get('message')
  onMessage({ source: contentWindow, data: { type: 'dv-view-height', nonce: 'wrong', height: 300 } })
  assert.equal(lastHeight, null)
  onMessage({ source: contentWindow, data: { type: 'dv-view-height', nonce, height: 420 } })
  assert.equal(lastHeight, 420)

  const doc = frameDocument('<meta http-equiv="refresh" content="0;url=https://evil.test"><base href="https://evil.test"><iframe src="https://evil.test"></iframe><p>safe</p>', {}, 'n1')
  assert.doesNotMatch(doc, /http-equiv\s*=\s*["']?refresh/i)
  assert.doesNotMatch(doc, /<base\b/i)
  assert.doesNotMatch(doc, /<iframe\b/i)
  assert.match(doc, /connect-src 'none'/)

  const hostRequire = createRichHostRequire(react, reactDom)
  const jsxRuntime = hostRequire('react/jsx-runtime')
  const el = jsxRuntime.jsxs('div', { id: 'x', children: ['a', 'b'] }, 'k1')
  assert.equal(el.props.key, 'k1')
  assert.throws(() => hostRequire('fs'), /unsupported external module/)
})
