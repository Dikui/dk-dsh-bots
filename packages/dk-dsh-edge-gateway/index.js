// Optional dk-dsh-bots addon for the Edge mobile gateway, mobile Web PWA, and
// Feishu / Bark / Webhook push dispatcher. Not installed as a standalone DSH plugin:
// install into `$DSH_HOME/dk-dsh-gateway/addon/` via `bin/edge-cli.mjs install` and
// `dk-dsh-bots` auto-loads it on startup. Disabled by default: creates no SQLite file,
// binds no port, and registers no listeners unless enabled via `config.enabled`,
// `DK_EDGE_GATEWAY=1`, or `$DSH_HOME/dk-dsh-gateway/config.json` (`{ "enabled": true }`).
import { normalizeFeishuConfig } from './src/push.js'
import { createEdgeGatewayServer, DEFAULT_EDGE_HOST, DEFAULT_EDGE_PORT } from './src/server.js'
import { defaultGatewayConfigPath, defaultGatewayDbPath, readGatewayConfig } from './src/store.js'

export const name = 'dk-dsh-edge-gateway'
export const inject = ['dkBots']

export { createEdgeGatewayServer, DEFAULT_EDGE_HOST, DEFAULT_EDGE_PORT }

export function resolveEdgeSettings(config = {}, dshHome = config?.dshHome ?? process.env.DSH_HOME) {
  const cfg = config && typeof config === 'object' ? config : {}
  const fileCfg = readGatewayConfig(cfg.configPath ?? defaultGatewayConfigPath(dshHome))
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
  const fileFeishu = fileCfg.feishu && typeof fileCfg.feishu === 'object' && !Array.isArray(fileCfg.feishu) ? fileCfg.feishu : {}
  const cfgFeishu = cfg.feishu && typeof cfg.feishu === 'object' && !Array.isArray(cfg.feishu) ? cfg.feishu : {}
  let envAuthOnly
  if (process.env.DK_EDGE_FEISHU_AUTH_ONLY === '1' || process.env.DK_EDGE_FEISHU_AUTH_ONLY === 'true') {
    envAuthOnly = true
  } else if (process.env.DK_EDGE_FEISHU_AUTH_ONLY === '0' || process.env.DK_EDGE_FEISHU_AUTH_ONLY === 'false') {
    envAuthOnly = false
  }
  let envAutoProvision
  if (process.env.DK_EDGE_FEISHU_AUTO_PROVISION === '1' || process.env.DK_EDGE_FEISHU_AUTO_PROVISION === 'true') {
    envAutoProvision = true
  } else if (process.env.DK_EDGE_FEISHU_AUTO_PROVISION === '0' || process.env.DK_EDGE_FEISHU_AUTO_PROVISION === 'false') {
    envAutoProvision = false
  }
  const feishu = normalizeFeishuConfig({
    ...fileFeishu,
    ...(process.env.DK_EDGE_FEISHU_APP_ID ? { appId: process.env.DK_EDGE_FEISHU_APP_ID } : {}),
    ...(process.env.DK_EDGE_FEISHU_APP_SECRET ? { appSecret: process.env.DK_EDGE_FEISHU_APP_SECRET } : {}),
    ...(process.env.DK_EDGE_FEISHU_API_BASE ? { apiBaseUrl: process.env.DK_EDGE_FEISHU_API_BASE } : {}),
    ...(process.env.DK_EDGE_FEISHU_AUTHORIZE_BASE ? { authorizeBaseUrl: process.env.DK_EDGE_FEISHU_AUTHORIZE_BASE } : {}),
    ...(process.env.DK_EDGE_FEISHU_LINK_MODE ? { linkMode: process.env.DK_EDGE_FEISHU_LINK_MODE } : {}),
    ...(process.env.DK_EDGE_FEISHU_WEB_URL ? { webBaseUrl: process.env.DK_EDGE_FEISHU_WEB_URL } : {}),
    ...(envAuthOnly !== undefined ? { authOnly: envAuthOnly } : {}),
    ...(envAutoProvision !== undefined ? { autoProvision: envAutoProvision } : {}),
    ...(process.env.DK_EDGE_FEISHU_DEFAULT_BOTS ? { defaultBotIds: process.env.DK_EDGE_FEISHU_DEFAULT_BOTS } : {}),
    ...(process.env.DK_EDGE_FEISHU_DEFAULT_RATE !== undefined && process.env.DK_EDGE_FEISHU_DEFAULT_RATE !== '' ? { defaultRateLimitPerMin: process.env.DK_EDGE_FEISHU_DEFAULT_RATE } : {}),
    ...(process.env.DK_EDGE_FEISHU_DEFAULT_DAILY !== undefined && process.env.DK_EDGE_FEISHU_DEFAULT_DAILY !== '' ? { defaultDailyQuota: process.env.DK_EDGE_FEISHU_DEFAULT_DAILY } : {}),
    ...(process.env.DK_EDGE_FEISHU_DEFAULT_CONCURRENT !== undefined && process.env.DK_EDGE_FEISHU_DEFAULT_CONCURRENT !== '' ? { defaultMaxConcurrentRuns: process.env.DK_EDGE_FEISHU_DEFAULT_CONCURRENT } : {}),
    ...(process.env.DK_EDGE_FEISHU_DEFAULT_PUSH_PRIVACY ? { defaultPushPrivacy: process.env.DK_EDGE_FEISHU_DEFAULT_PUSH_PRIVACY } : {}),
    ...cfgFeishu,
  })
  return {
    enabled,
    host: cfg.host ?? fileCfg.host ?? DEFAULT_EDGE_HOST,
    port,
    dbPath: cfg.dbPath ?? fileCfg.dbPath ?? defaultGatewayDbPath(dshHome),
    onlyWhenWritable: cfg.onlyWhenWritable !== false,
    allowInsecureLoopbackPush: cfg.allowInsecureLoopbackPush === true,
    feishu,
  }
}

export function apply(ctx, config = {}) {
  const settings = resolveEdgeSettings(config, config?.dshHome ?? process.env.DSH_HOME)
  if (!settings.enabled) return { enabled: false, dispose() {} }

  const backend = typeof ctx?.get === 'function' ? (ctx.get('dkBots') ?? ctx.dkBots) : ctx?.dkBots
  if (!backend) {
    throw new Error('dk-dsh-edge-gateway requires the dkBots service')
  }

  const info = (...args) => ctx.logger?.info?.(...args)
  const warn = (...args) => ctx.logger?.warn?.(...args)
  const gateway = createEdgeGatewayServer({
    dbPath: settings.dbPath,
    backend,
    host: settings.host,
    port: settings.port,
    allowInsecureLoopbackPush: settings.allowInsecureLoopbackPush,
    feishu: settings.feishu,
    info,
    warn,
  })

  let closed = false
  const reconcile = () => {
    if (closed) return
    const writable = backend.getHostState()?.writable === true
    if (writable) {
      void gateway.start().catch(err => warn('edge-gateway: listen failed: %s', err?.message ?? err))
    } else if (settings.onlyWhenWritable) {
      void gateway.stop().catch(err => warn('edge-gateway: stop failed: %s', err?.message ?? err))
    }
  }

  reconcile()
  const offLease = backend.onWriteLeaseChanged?.(() => reconcile())
  void backend.listBots?.()
    .then(() => { if (!closed) reconcile() })
    .catch(err => { if (!closed) warn('edge-gateway: warmup failed: %s', err?.message ?? err) })

  const dispose = async () => {
    if (closed) return
    closed = true
    offLease?.()
    await gateway.close()
  }

  ctx.effect?.(() => dispose, 'dk-dsh-edge-gateway: server')
  return { enabled: true, gateway, dispose }
}
