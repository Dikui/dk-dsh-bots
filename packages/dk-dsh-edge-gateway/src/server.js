// Loopback-only HTTP server assembly for the built-in dk-dsh-bots edge gateway.
import { createServer } from 'node:http'
import { assertLoopbackHost, createGatewayAuth } from './auth.js'
import { createPushDispatcher, normalizeFeishuConfig } from './push.js'
import { createEdgeRequestHandler } from './routes.js'
import { createRunCoordinator } from './runs.js'
import { createGatewayStore, defaultGatewayDbPath } from './store.js'

export const DEFAULT_EDGE_HOST = '127.0.0.1'
export const DEFAULT_EDGE_PORT = 17900

export function createEdgeGatewayServer({
  dbPath,
  backend,
  host = DEFAULT_EDGE_HOST,
  port = DEFAULT_EDGE_PORT,
  fetchFn = globalThis.fetch,
  allowInsecureLoopbackPush = false,
  feishu = null,
  authOptions = {},
  webDir,
  info = () => {},
  warn = () => {},
} = {}) {
  const bindHost = assertLoopbackHost(host)
  const feishuCfg = normalizeFeishuConfig(feishu)
  const store = createGatewayStore(dbPath ?? defaultGatewayDbPath())
  const auth = createGatewayAuth(store, { ...authOptions, authOnlyFeishu: Boolean(feishuCfg?.authOnly) })
  const pushDispatcher = createPushDispatcher({ store, fetchFn, allowInsecureLoopbackPush, feishu, warn })
  const sharedBotIds = new Set(feishuCfg?.autoProvision ? feishuCfg.defaultBotIds : [])
  const runs = createRunCoordinator({ store, backend, pushDispatcher, sharedBotIds })
  const handler = createEdgeRequestHandler({
    store,
    auth,
    backend,
    runs,
    pushDispatcher,
    allowInsecureLoopbackPush,
    feishu,
    fetchFn,
    ...(webDir ? { webDir } : {}),
  })
  const server = createServer((req, res) => {
    void handler(req, res)
  })

  let listening = false
  let boundPort = null
  let closed = false
  let closePromise = null
  let lifecycle = Promise.resolve()

  const enqueue = (task) => {
    const run = lifecycle.then(task)
    lifecycle = run.catch(() => {})
    return run
  }

  const start = () => enqueue(() => new Promise((resolve, reject) => {
    if (closed) { reject(new Error('edge-gateway: server is closed')); return }
    if (listening) { resolve(boundPort); return }
    const onError = (err) => { reject(err) }
    server.once('error', onError)
    server.listen(port, bindHost, () => {
      server.off('error', onError)
      listening = true
      const addr = server.address()
      boundPort = typeof addr === 'object' && addr ? addr.port : port
      info('edge-gateway: listening on http://%s:%d', bindHost, boundPort)
      resolve(boundPort)
    })
  }))

  const stop = () => enqueue(() => new Promise((resolve) => {
    if (!listening) { resolve(); return }
    server.close(() => {
      listening = false
      boundPort = null
      info('edge-gateway: stopped')
      resolve()
    })
  }))

  const close = () => {
    closed = true
    if (!closePromise) {
      closePromise = (async () => {
        try {
          await stop()
        } finally {
          runs.dispose()
          store.close()
        }
      })()
    }
    return closePromise
  }

  return {
    store,
    auth,
    runs,
    pushDispatcher,
    start,
    stop,
    close,
    get listening() { return listening },
    get host() { return bindHost },
    get port() { return boundPort },
  }
}
