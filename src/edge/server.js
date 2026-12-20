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
  const runs = createRunCoordinator({ store, backend, pushDispatcher })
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
  let lifecycle = Promise.resolve()

  const start = () => {
    lifecycle = lifecycle.then(() => new Promise((resolve, reject) => {
      if (listening) { resolve(boundPort); return }
      server.once('error', reject)
      server.listen(port, bindHost, () => {
        server.off('error', reject)
        listening = true
        const addr = server.address()
        boundPort = typeof addr === 'object' && addr ? addr.port : port
        info('edge-gateway: listening on http://%s:%d', bindHost, boundPort)
        resolve(boundPort)
      })
    }))
    return lifecycle
  }

  const stop = () => {
    lifecycle = lifecycle.then(() => new Promise((resolve) => {
      if (!listening) { resolve(); return }
      server.close(() => {
        listening = false
        boundPort = null
        info('edge-gateway: stopped')
        resolve()
      })
    }))
    return lifecycle
  }

  const close = async () => {
    await stop()
    runs.dispose()
    store.close()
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
