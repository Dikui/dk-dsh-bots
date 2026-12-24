// Optional dk-dsh-bots addon (addonApiVersion: 2) for the pure stateless Remote MCP
// (2025-11-25) gateway. Installed into `$DSH_HOME/dk-dsh-gateway/addon/` via
// `bin/edge-addon.mjs install` and auto-loaded by `dk-dsh-bots` after verifying
// `addonApiVersion === 2` and manifest `dkBotsAddonApiVersion === 2`.
// Disabled by default: opens no SQLite DB, subscribes to no events, binds no port,
// and registers no edge-admin controller unless enabled and holding a `locked` lease.
import { createEdgeGatewayServer, DEFAULT_EDGE_HOST, DEFAULT_EDGE_PORT, isLockedLease, leaseKeyOf } from './src/server.js'
import { defaultGatewayConfigPath, defaultGatewayDbPath, readGatewayConfig } from './src/store.js'

export const name = 'dk-dsh-edge-gateway'
export const addonApiVersion = 2
export const inject = ['dkBots']

export { createEdgeGatewayServer, DEFAULT_EDGE_HOST, DEFAULT_EDGE_PORT }

export function resolveEdgeSettings(config = {}, dshHome = config?.dshHome ?? process.env.DSH_HOME) {
  const cfg = config && typeof config === 'object' ? config : {}
  const configPath = cfg.configPath ?? defaultGatewayConfigPath(dshHome)
  const fileCfg = readGatewayConfig(configPath)
  let enabled = false
  if (typeof cfg.enabled === 'boolean') {
    enabled = cfg.enabled
  } else if (process.env.DK_EDGE_GATEWAY === '1' || process.env.DK_EDGE_GATEWAY === 'true') {
    enabled = true
  } else if (process.env.DK_EDGE_GATEWAY === '0' || process.env.DK_EDGE_GATEWAY === 'false') {
    enabled = false
  } else if (fileCfg.enabled === true) {
    enabled = true
  }
  const rawPort = cfg.port ?? fileCfg.port ?? DEFAULT_EDGE_PORT
  const port = Number.isInteger(rawPort) && rawPort >= 0 && rawPort <= 65535 ? rawPort : DEFAULT_EDGE_PORT
  return {
    enabled,
    host: cfg.host ?? fileCfg.host ?? DEFAULT_EDGE_HOST,
    port,
    dbPath: cfg.dbPath ?? fileCfg.dbPath ?? defaultGatewayDbPath(dshHome),
    configPath,
    publicBaseUrl: cfg.publicBaseUrl ?? fileCfg.publicBaseUrl ?? null,
    accessPasscode: cfg.accessPasscode !== undefined ? cfg.accessPasscode : (fileCfg.accessPasscode ?? null),
    trustedProxy: typeof cfg.trustedProxy === 'boolean' ? cfg.trustedProxy : fileCfg.trustedProxy === true,
    allowedOrigins: Array.isArray(cfg.allowedOrigins) ? cfg.allowedOrigins : [],
  }
}

export function apply(ctx, config = {}) {
  const settings = resolveEdgeSettings(config, config?.dshHome ?? process.env.DSH_HOME)
  if (!settings.enabled) return { enabled: false, ready: Promise.resolve(), dispose() {} }

  const backend = typeof ctx?.get === 'function' ? (ctx.get('dkBots') ?? ctx.dkBots) : ctx?.dkBots
  if (!backend) {
    throw new Error('dk-dsh-edge-gateway requires the dkBots service')
  }
  if (backend.apiVersion !== 2) {
    throw new Error(`dk-dsh-edge-gateway requires dkBots apiVersion 2 (got ${backend.apiVersion})`)
  }

  const info = (...args) => ctx.logger?.info?.(...args)
  const warn = (...args) => ctx.logger?.warn?.(...args)
  // Constructor opens NO SQLite DB and creates NO backend subscriptions.
  const gateway = createEdgeGatewayServer({
    dbPath: settings.dbPath,
    configPath: settings.configPath,
    backend,
    host: settings.host,
    port: settings.port,
    publicBaseUrl: settings.publicBaseUrl,
    accessPasscode: settings.accessPasscode,
    trustedProxy: settings.trustedProxy,
    allowedOrigins: settings.allowedOrigins,
    info,
    warn,
  })

  let closed = false
  let reconcileQueue = Promise.resolve()

  const runReconcile = async () => {
    if (closed) return
    try {
      // Strictly await ensureLoaded() + acquireWriteLease() and require access === 'locked'.
      if (typeof backend.ensureLoaded === 'function') {
        await backend.ensureLoaded()
      }
      if (closed) return
      const lease = typeof backend.acquireWriteLease === 'function'
        ? await backend.acquireWriteLease()
        : backend.getWriteLease?.()
      if (closed) return
      if (!isLockedLease(lease)) {
        await gateway.stop()
        return
      }
      const nextKey = leaseKeyOf(lease)
      if (gateway.listening && gateway.leaseKey === nextKey) return
      await gateway.start(lease)
    } catch (err) {
      warn('edge-gateway: reconcile failed: %s', err?.message ?? err)
      try { await gateway.stop() } catch { /* ignore */ }
    }
  }

  const reconcile = () => {
    reconcileQueue = reconcileQueue.then(runReconcile, runReconcile)
    return reconcileQueue
  }

  const offLease = backend.onWriteLeaseChanged?.((nextLease) => {
    if (closed) return
    // Synchronously invalidate the previous generation before async teardown/re-acquire.
    const hintLease = nextLease && typeof nextLease === 'object' && 'access' in nextLease
      ? nextLease
      : backend.getWriteLease?.()
    gateway.invalidateImmediately(hintLease)
    void reconcile()
  })

  const ready = reconcile()

  const dispose = async () => {
    if (closed) return
    closed = true
    offLease?.()
    await reconcileQueue.catch(() => {})
    await gateway.close()
  }

  ctx.effect?.(() => dispose, 'dk-dsh-edge-gateway: server')
  return { enabled: true, gateway, ready, dispose }
}
