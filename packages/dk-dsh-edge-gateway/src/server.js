// Loopback-only pure Remote MCP HTTP server assembly with locked write-lease lifecycle.
// CRITICAL (v2.3 §3.6 / B3): createEdgeGatewayServer NEVER opens SQLite or subscribes to
// backend events in the constructor. Resources are created ONLY after a locked write lease
// is verified, and fully torn down whenever (access, epoch, serial) changes or is lost.
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { assertLoopbackHost, createGatewayAuth, generateToken } from './auth.js'
import { createMcpHandler } from './mcp.js'
import { createEdgeRequestHandler } from './routes.js'
import { createRunCoordinator } from './runs.js'
import {
  createGatewayStore,
  defaultGatewayConfigPath,
  defaultGatewayDbPath,
  readGatewayConfig,
  validateHttpsPublicBaseUrl,
  writeGatewayConfig,
} from './store.js'

export const DEFAULT_EDGE_HOST = '127.0.0.1'
export const DEFAULT_EDGE_PORT = 17900
const PLACEHOLDER_TOKEN = '<YOUR_DKE_LIVE_TOKEN>'

export function isLockedLease(lease) {
  return Boolean(
    lease
    && typeof lease === 'object'
    && lease.access === 'locked'
    && Number.isInteger(lease.epoch)
    && Number.isInteger(lease.serial),
  )
}

export function leaseKeyOf(lease) {
  if (!lease || typeof lease !== 'object') return null
  return `${lease.access ?? ''}:${lease.epoch ?? ''}:${lease.serial ?? ''}`
}

function buildConnectInfo({ publicBaseUrl, userId }) {
  const base = (publicBaseUrl || 'https://bot.example.com').replace(/\/+$/, '')
  const mcpUrl = `${base}/mcp`
  return {
    userId: userId ?? null,
    publicBaseUrl: base,
    mcpUrl,
    placeholderToken: PLACEHOLDER_TOKEN,
    templates: {
      claudeCode: `claude mcp add --transport http dk-bots ${mcpUrl} --header "Authorization: Bearer ${PLACEHOLDER_TOKEN}"`,
      codex: [
        '[mcp_servers.dk_bots]',
        `url = "${mcpUrl}"`,
        'bearer_token_env_var = "DK_BOTS_TOKEN"',
        '# Optional for non-interactive `codex exec`:',
        '# default_tools_approval_mode = "approve"',
      ].join('\n'),
      dsh: [
        '- id: mcp-dk-bots',
        "  name: '@deepseek-ai/dsh-mcp-client'",
        '  config:',
        '    serverName: dk_bots',
        '    transport: streamable-http',
        `    url: ${mcpUrl}`,
        '    headers:',
        "      Authorization: !!js '`Bearer ${process.env.DK_BOTS_TOKEN}`'",
      ].join('\n'),
      mcpRemote: `npx mcp-remote ${mcpUrl} --header "Authorization: Bearer \${DK_BOTS_TOKEN}"`,
    },
  }
}

export function createEdgeGatewayServer({
  dbPath,
  configPath,
  backend,
  host = DEFAULT_EDGE_HOST,
  port = DEFAULT_EDGE_PORT,
  publicBaseUrl = null,
  trustedProxy = false,
  allowedOrigins = [],
  authOptions = {},
  info = () => {},
  warn = () => {},
} = {}) {
  const bindHost = assertLoopbackHost(host)
  const resolvedDbPath = dbPath ?? defaultGatewayDbPath()
  const resolvedConfigPath = configPath ?? defaultGatewayConfigPath()

  let livePublicBaseUrl = (() => {
    try {
      return validateHttpsPublicBaseUrl(publicBaseUrl)
    } catch {
      return null
    }
  })()
  let liveTrustedProxy = trustedProxy === true

  let generation = 0
  let active = null // { gen, lease, leaseKey, store, auth, runs, server, boundPort, unregisterAdmin }
  let pendingLeaseKey = null
  let closed = false
  let lifecycle = Promise.resolve()

  const enqueue = (task) => {
    const run = lifecycle.then(task)
    lifecycle = run.catch(() => {})
    return run
  }

  const assertLeaseForAdmin = (gen, lease, context) => {
    if (closed || !active || active.gen !== gen || active.store.isClosed()) {
      throw Object.assign(new Error('Edge gateway write lease lost.'), { code: 'ELOCKLOST' })
    }
    if (typeof backend?.assertWriteLease === 'function') {
      backend.assertWriteLease(lease, context)
    }
  }

  const reconcileDeletedBots = async (gen, lease, store) => {
    if (closed || !active || active.gen !== gen || store.isClosed() || typeof backend?.listBots !== 'function') return
    let bots
    try {
      bots = await backend.listBots()
    } catch (err) {
      warn('edge-gateway: reconcileDeletedBots listBots failed: %s', err?.message ?? err)
      return
    }
    if (!Array.isArray(bots) || closed || !active || active.gen !== gen || store.isClosed() || !isLockedLease(lease)) return
    const liveIds = new Set(bots.filter(b => b && typeof b.id === 'string').map(b => b.id))
    for (const thr of store.listThreads()) {
      if (!liveIds.has(thr.botId)) {
        try { store.archiveThread(thr.threadId) } catch (err) {
          warn('edge-gateway: archive orphan thread %s failed: %s', thr.threadId, err?.message ?? err)
        }
      }
    }
    for (const grant of store.listAllGrants()) {
      if (!liveIds.has(grant.botId)) {
        try { store.revokeGrant(grant.userId, grant.botId) } catch (err) {
          warn('edge-gateway: revoke orphan grant %s/%s failed: %s', grant.userId, grant.botId, err?.message ?? err)
        }
      }
    }
  }

  const createAdminController = (gen, lease, store, runs) => ({
    async status() {
      assertLeaseForAdmin(gen, lease, 'edge-admin-status')
      return {
        available: true,
        writable: true,
        listening: Boolean(active && active.gen === gen && active.boundPort !== null),
        host: bindHost,
        port: active?.boundPort ?? null,
        lease: { access: lease.access, epoch: lease.epoch, serial: lease.serial },
        publicBaseUrl: livePublicBaseUrl,
        trustedProxy: liveTrustedProxy,
        ...store.stats(),
      }
    },

    async configUpdate({ publicBaseUrl: nextUrl } = {}) {
      assertLeaseForAdmin(gen, lease, 'edge-admin-config-update')
      const validated = validateHttpsPublicBaseUrl(nextUrl)
      writeGatewayConfig(resolvedConfigPath, { publicBaseUrl: validated })
      livePublicBaseUrl = validated
      return { ok: true, publicBaseUrl: validated }
    },

    async usersList() {
      assertLeaseForAdmin(gen, lease, 'edge-admin-users-list')
      return { users: store.listUsers() }
    },

    async userSave(data = {}) {
      assertLeaseForAdmin(gen, lease, 'edge-admin-user-save')
      const id = typeof data.id === 'string' ? data.id.trim() : ''
      if (id === '') throw Object.assign(new Error('User id is required.'), { status: 400, code: 'edge/invalid-user' })
      const user = store.saveUser({
        id,
        name: typeof data.name === 'string' ? data.name.trim() : undefined,
        rateLimitPerMin: data.rateLimitPerMin,
        dailyQuota: data.dailyQuota,
        maxConcurrentRuns: data.maxConcurrentRuns,
      })
      return { ok: true, user }
    },

    async userToggle({ id, enabled } = {}) {
      assertLeaseForAdmin(gen, lease, 'edge-admin-user-toggle')
      const cleanId = typeof id === 'string' ? id.trim() : ''
      if (cleanId === '') throw Object.assign(new Error('User id is required.'), { status: 400, code: 'edge/invalid-user' })
      const ok = store.setUserEnabled(cleanId, Boolean(enabled))
      if (!ok) throw Object.assign(new Error('User not found.'), { status: 404, code: 'edge/not-found' })
      return { ok: true, id: cleanId, enabled: Boolean(enabled), user: store.getUser(cleanId) }
    },

    async tokensList({ userId } = {}) {
      assertLeaseForAdmin(gen, lease, 'edge-admin-tokens-list')
      const cleanUserId = typeof userId === 'string' && userId.trim() !== '' ? userId.trim() : undefined
      return { tokens: store.listTokens(cleanUserId) }
    },

    async tokenCreate({ userId, label = '' } = {}) {
      assertLeaseForAdmin(gen, lease, 'edge-admin-token-create')
      const cleanUserId = typeof userId === 'string' ? userId.trim() : ''
      if (!cleanUserId || !store.getUser(cleanUserId)) {
        throw Object.assign(new Error('Unknown user.'), { status: 404, code: 'edge/not-found' })
      }
      const { raw, tokenHash, tokenPrefix } = generateToken()
      const rec = store.createToken({
        id: `tok_${randomUUID().slice(0, 8)}`,
        userId: cleanUserId,
        label: typeof label === 'string' ? label.trim().slice(0, 100) : '',
        tokenHash,
        tokenPrefix,
      })
      // Plaintext token returned ONCE here; only SHA-256 hash is persisted.
      return { ok: true, ...rec, token: raw }
    },

    async tokenRevoke({ tokenId } = {}) {
      assertLeaseForAdmin(gen, lease, 'edge-admin-token-revoke')
      const cleanId = typeof tokenId === 'string' ? tokenId.trim() : ''
      if (!cleanId) throw Object.assign(new Error('tokenId is required.'), { status: 400, code: 'edge/invalid-token' })
      const ok = store.revokeToken(cleanId)
      if (!ok) throw Object.assign(new Error('Active token not found.'), { status: 404, code: 'edge/not-found' })
      return { ok: true, tokenId: cleanId }
    },

    async grantsList({ userId, botId } = {}) {
      assertLeaseForAdmin(gen, lease, 'edge-admin-grants-list')
      const cleanUserId = typeof userId === 'string' && userId.trim() !== '' ? userId.trim() : undefined
      const cleanBotId = typeof botId === 'string' && botId.trim() !== '' ? botId.trim() : undefined
      return { grants: store.listAllGrants({ userId: cleanUserId, botId: cleanBotId }) }
    },

    async grantSet({ userId, botId, granted } = {}) {
      assertLeaseForAdmin(gen, lease, 'edge-admin-grant-set')
      const cleanUserId = typeof userId === 'string' ? userId.trim() : ''
      const cleanBotId = typeof botId === 'string' ? botId.trim() : ''
      if (!cleanUserId || !cleanBotId) {
        throw Object.assign(new Error('userId and botId are required.'), { status: 400, code: 'edge/invalid-grant' })
      }
      if (granted) {
        const user = store.getUser(cleanUserId)
        if (!user || !user.enabled) {
          throw Object.assign(new Error('User not found or disabled.'), { status: 404, code: 'edge/not-found' })
        }
        const bot = await backend.getBot(cleanBotId)
        assertLeaseForAdmin(gen, lease, 'edge-admin-grant-set-post')
        if (!bot || bot.externalAccess !== true || bot.isMain === true) {
          throw Object.assign(
            new Error('Only non-Main Bots with externalAccess enabled can be granted.'),
            { status: 400, code: 'edge/bot-not-external' },
          )
        }
        store.grantBot({ userId: cleanUserId, botId: cleanBotId })
        return { ok: true, userId: cleanUserId, botId: cleanBotId, granted: true }
      }
      const revoked = store.revokeGrant(cleanUserId, cleanBotId)
      return { ok: true, userId: cleanUserId, botId: cleanBotId, granted: false, revoked }
    },

    async connectInfo({ userId, publicBaseUrl: overrideUrl } = {}) {
      assertLeaseForAdmin(gen, lease, 'edge-admin-connect-info')
      const fromOverride = overrideUrl !== undefined && overrideUrl !== ''
        ? validateHttpsPublicBaseUrl(overrideUrl)
        : null
      const diskCfg = readGatewayConfig(resolvedConfigPath)
      const effectiveUrl = fromOverride ?? livePublicBaseUrl ?? diskCfg.publicBaseUrl ?? null
      return buildConnectInfo({ publicBaseUrl: effectiveUrl, userId })
    },

    async threadsList({ userId, botId } = {}) {
      assertLeaseForAdmin(gen, lease, 'edge-admin-threads-list')
      await reconcileDeletedBots(gen, lease, store)
      assertLeaseForAdmin(gen, lease, 'edge-admin-threads-list-post')
      const cleanUserId = typeof userId === 'string' && userId.trim() !== '' ? userId.trim() : undefined
      const cleanBotId = typeof botId === 'string' && botId.trim() !== '' ? botId.trim() : undefined
      const threads = store.listThreads({ userId: cleanUserId, botId: cleanBotId })
      const enriched = threads.map((thr) => {
        const latestRun = store.getLatestRunByThread(thr.threadId)
        return {
          ...thr,
          activeRun: latestRun ? {
            runId: latestRun.runId,
            rootWorkId: latestRun.rootWorkId,
            status: latestRun.status,
            stateVersion: latestRun.stateVersion,
            needsInput: latestRun.needsInput,
            approvalSummary: latestRun.approvalSummary,
            updatedAt: latestRun.updatedAt,
          } : null,
        }
      })
      return { threads: enriched }
    },

    async runCancel({ runId, rootWorkId } = {}) {
      assertLeaseForAdmin(gen, lease, 'edge-admin-run-cancel')
      return runs.adminCancelRun({ runId, rootWorkId })
    },
  })

  const teardownInstance = async (instance) => {
    if (!instance) return
    if (active === instance) active = null
    // 1. Immediately unregister admin controller, unsubscribe bot events, and dispose runs.
    try { instance.unregisterAdmin?.() } catch (err) {
      warn('edge-gateway: unregisterEdgeAdmin failed: %s', err?.message ?? err)
    }
    try { instance.unsubBotEvents?.() } catch (err) {
      warn('edge-gateway: unsubscribe bot events failed: %s', err?.message ?? err)
    }
    try { instance.runs?.dispose() } catch (err) {
      warn('edge-gateway: runs dispose failed: %s', err?.message ?? err)
    }
    // 2. Stop HTTP server cleanly.
    if (instance.server && instance.boundPort !== null) {
      await new Promise((resolve) => {
        try { instance.server.closeAllConnections?.() } catch { /* ignore */ }
        instance.server.close(() => resolve())
      })
      instance.boundPort = null
      info('edge-gateway: stopped')
    }
    // 3. Close SQLite DB handle cleanly before a new generation can open it.
    try { instance.store?.close() } catch (err) {
      warn('edge-gateway: store close failed: %s', err?.message ?? err)
    }
  }

  const invalidateImmediately = (nextLease) => {
    const nextKey = isLockedLease(nextLease) ? leaseKeyOf(nextLease) : null
    if (!active && pendingLeaseKey === null) return
    if (active && nextKey !== null && active.leaseKey === nextKey) return
    if (!active && pendingLeaseKey !== null && nextKey === pendingLeaseKey) return
    // Immediately invalidate generation so in-flight async writes and start() refuse to proceed.
    generation += 1
    pendingLeaseKey = null
    if (active) {
      try { active.unregisterAdmin?.() } catch { /* ignore */ }
      active.unregisterAdmin = null
      try { active.unsubBotEvents?.() } catch { /* ignore */ }
      active.unsubBotEvents = null
      try { active.runs?.dispose() } catch { /* ignore */ }
    }
  }

  const start = (explicitLease) => enqueue(async () => {
    if (closed) throw new Error('edge-gateway: server is closed')
    const lease = explicitLease ?? backend?.getWriteLease?.()
    if (!isLockedLease(lease)) {
      throw Object.assign(
        new Error(`edge-gateway requires a locked write lease (got access=${String(lease?.access)})`),
        { code: 'ELOCKLOST', status: 503 },
      )
    }
    const targetKey = leaseKeyOf(lease)
    if (active && active.leaseKey === targetKey && active.boundPort !== null) {
      return active.boundPort
    }

    // Tear down any previous generation completely (even if boolean writable remained true!).
    if (active) {
      generation += 1
      await teardownInstance(active)
    }

    generation += 1
    const myGen = generation
    pendingLeaseKey = targetKey
    const isCurrent = () => !closed && generation === myGen

    let store = null
    let runs = null
    let server = null
    let unregisterAdmin = null
    try {
      store = createGatewayStore(resolvedDbPath)
      const auth = createGatewayAuth(store, { ...authOptions, trustedProxy: liveTrustedProxy })
      runs = createRunCoordinator({
        store,
        auth,
        backend,
        lease,
        isActive: isCurrent,
        warn,
      })
      const mcp = createMcpHandler({ store, backend, runs, auth })
      const handler = createEdgeRequestHandler({
        store,
        auth,
        mcp,
        isWritable: () => {
          if (!isCurrent() || !isLockedLease(lease)) return false
          if (typeof backend?.getWriteLease === 'function') {
            const currentLease = backend.getWriteLease()
            if (currentLease !== undefined && leaseKeyOf(currentLease) !== targetKey) return false
          }
          return true
        },
        getPublicBaseUrl: () => livePublicBaseUrl,
        allowedOrigins,
        trustedProxy: liveTrustedProxy,
      })
      server = createServer((req, res) => {
        void handler(req, res)
      })
      const boundPort = await new Promise((resolve, reject) => {
        const onError = err => reject(err)
        server.once('error', onError)
        server.listen(port, bindHost, () => {
          server.off('error', onError)
          const addr = server.address()
          resolve(typeof addr === 'object' && addr ? addr.port : port)
        })
      })
      const instance = {
        gen: myGen,
        lease,
        leaseKey: targetKey,
        store,
        auth,
        runs,
        server,
        boundPort,
        unregisterAdmin: null,
        unsubBotEvents: null,
      }
      if (!isCurrent()) {
        await teardownInstance(instance)
        throw Object.assign(new Error('edge-gateway activation superseded by lease change'), { code: 'ELOCKLOST' })
      }
      pendingLeaseKey = null
      active = instance
      if (typeof backend?.subscribe === 'function') {
        const unsub = backend.subscribe((ev) => {
          if (ev?.type === 'bot.deleted' && typeof ev.botId === 'string' && ev.botId !== '' && isCurrent() && !store.isClosed() && isLockedLease(lease)) {
            try {
              store.archiveThreadsByBot(ev.botId)
              store.revokeGrantsByBot(ev.botId)
            } catch (err) {
              warn('edge-gateway: bot.deleted cleanup failed for %s: %s', ev.botId, err?.message ?? err)
            }
          }
        })
        instance.unsubBotEvents = typeof unsub === 'function' ? unsub : null
      }
      if (typeof backend?.registerEdgeAdmin === 'function') {
        unregisterAdmin = backend.registerEdgeAdmin(createAdminController(myGen, lease, store, runs))
        instance.unregisterAdmin = typeof unregisterAdmin === 'function' ? unregisterAdmin : null
      }
      void reconcileDeletedBots(myGen, lease, store).catch(() => {})
      info('edge-gateway: listening on http://%s:%d (lease=%s)', bindHost, boundPort, targetKey)
      return boundPort
    } catch (err) {
      if (pendingLeaseKey === targetKey) pendingLeaseKey = null
      if (unregisterAdmin) {
        try { unregisterAdmin() } catch { /* ignore */ }
      }
      try { runs?.dispose() } catch { /* ignore */ }
      if (server && server.listening) {
        await new Promise((resolve) => {
          try { server.closeAllConnections?.() } catch { /* ignore */ }
          server.close(() => resolve())
        })
      }
      try { store?.close() } catch { /* ignore */ }
      throw err
    }
  })

  const stop = () => enqueue(async () => {
    generation += 1
    if (!active) return
    await teardownInstance(active)
  })

  const close = async () => {
    closed = true
    generation += 1
    await stop()
  }

  return {
    get store() { return active?.store ?? null },
    get auth() { return active?.auth ?? null },
    get runs() { return active?.runs ?? null },
    get listening() { return Boolean(active && active.boundPort !== null) },
    get host() { return bindHost },
    get port() { return active?.boundPort ?? null },
    get leaseKey() { return active?.leaseKey ?? null },
    get generation() { return generation },
    invalidateImmediately,
    start,
    stop,
    close,
  }
}
