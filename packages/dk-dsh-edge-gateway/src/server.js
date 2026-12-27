// Loopback-only pure Remote MCP HTTP server assembly with locked write-lease lifecycle.
// CRITICAL (v2.3 §3.6 / B3): createEdgeGatewayServer NEVER opens SQLite or subscribes to
// backend events in the constructor. Resources are created ONLY after a locked write lease
// is verified, and fully torn down whenever (access, epoch, serial) changes or is lost.
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { createAttachmentService } from './attachments.js'
import { assertLoopbackHost, createGatewayAuth, generateToken } from './auth.js'
import { buildConnectInfo } from './connect-templates.js'
import { createMcpHandler } from './mcp.js'
import { createOAuthHandler } from './oauth.js'
import { createEdgeRequestHandler } from './routes.js'
import { createRunCoordinator } from './runs.js'
import { buildShortcutFile, canSignShortcut } from './shortcut.js'
import {
  createGatewayStore,
  defaultGatewayConfigPath,
  defaultGatewayDbPath,
  readGatewayConfig,
  validateAccessPasscode,
  validateHttpsPublicBaseUrl,
  writeGatewayConfig,
} from './store.js'

export const DEFAULT_EDGE_HOST = '127.0.0.1'
export const DEFAULT_EDGE_PORT = 17900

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

export function createEdgeGatewayServer({
  dbPath,
  configPath,
  backend,
  host = DEFAULT_EDGE_HOST,
  port = DEFAULT_EDGE_PORT,
  publicBaseUrl = null,
  accessPasscode = null,
  trustedProxy = false,
  allowedOrigins = [],
  authOptions = {},
  oauthOptions = {},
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
  let liveAccessPasscode = (() => {
    try {
      return validateAccessPasscode(accessPasscode)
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

  const nowMsFn = typeof oauthOptions?.now === 'function' ? oauthOptions.now : Date.now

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
        accessPasscode: liveAccessPasscode,
        trustedProxy: liveTrustedProxy,
        ...store.stats(),
      }
    },

    async configUpdate(patch = {}) {
      assertLeaseForAdmin(gen, lease, 'edge-admin-config-update')
      const safePatch = patch && typeof patch === 'object' ? patch : {}
      const diskPatch = {}
      if (Object.prototype.hasOwnProperty.call(safePatch, 'publicBaseUrl')) {
        diskPatch.publicBaseUrl = validateHttpsPublicBaseUrl(safePatch.publicBaseUrl)
      }
      if (Object.prototype.hasOwnProperty.call(safePatch, 'accessPasscode')) {
        diskPatch.accessPasscode = validateAccessPasscode(safePatch.accessPasscode)
      }
      if (Object.keys(diskPatch).length > 0) {
        writeGatewayConfig(resolvedConfigPath, diskPatch)
        if (Object.prototype.hasOwnProperty.call(diskPatch, 'publicBaseUrl')) {
          livePublicBaseUrl = diskPatch.publicBaseUrl
        }
        if (Object.prototype.hasOwnProperty.call(diskPatch, 'accessPasscode')) {
          liveAccessPasscode = diskPatch.accessPasscode
        }
      }
      return { ok: true, publicBaseUrl: livePublicBaseUrl, accessPasscode: liveAccessPasscode }
    },

    async accessRequestsList() {
      assertLeaseForAdmin(gen, lease, 'edge-admin-access-requests-list')
      return { requests: store.listOAuthRequests({ nowMs: nowMsFn() }) }
    },

    async accessRequestApprove({
      requestId,
      userId,
      userName,
      botIds,
      rateLimitPerMin,
      dailyQuota,
      maxConcurrentRuns,
    } = {}) {
      assertLeaseForAdmin(gen, lease, 'edge-admin-access-request-approve')
      const nowMs = nowMsFn()
      const cleanReqId = typeof requestId === 'string' ? requestId.trim() : ''
      if (!cleanReqId) throw Object.assign(new Error('requestId is required.'), { status: 400, code: 'edge/invalid-request' })
      const req = store.getOAuthRequest(cleanReqId, nowMs)
      if (!req) throw Object.assign(new Error('Access request not found.'), { status: 404, code: 'edge/not-found' })
      if (req.status !== 'pending') {
        throw Object.assign(new Error(`Access request is already ${req.status}.`), { status: 409, code: 'edge/request-not-pending' })
      }
      const cleanBotIds = Array.isArray(botIds)
        ? [...new Set(botIds.filter(id => typeof id === 'string' && id.trim() !== '').map(id => id.trim()))]
        : []
      if (cleanBotIds.length === 0) {
        throw Object.assign(new Error('Select at least one external Bot to grant.'), { status: 400, code: 'edge/invalid-grant' })
      }
      for (const botId of cleanBotIds) {
        const bot = await backend.getBot(botId)
        assertLeaseForAdmin(gen, lease, 'edge-admin-access-request-approve-post')
        if (!bot || bot.externalAccess !== true || bot.isMain === true) {
          throw Object.assign(
            new Error('Only non-Main Bots with externalAccess enabled can be granted.'),
            { status: 400, code: 'edge/bot-not-external' },
          )
        }
      }
      const explicitUserId = typeof userId === 'string' ? userId.trim() : ''
      let user = null
      if (explicitUserId) {
        const existing = store.getUser(explicitUserId)
        if (existing) {
          if (!existing.enabled) {
            throw Object.assign(new Error('Selected member is disabled.'), { status: 400, code: 'edge/user-disabled' })
          }
          user = existing
        }
      }
      if (!user) {
        const displayName = (typeof userName === 'string' && userName.trim() !== '' ? userName.trim() : req.applicantName).slice(0, 60)
        let candidateId = explicitUserId
        if (!candidateId) {
          const slug = displayName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24)
          candidateId = slug || `member_${randomBytes(3).toString('hex')}`
        }
        let uniqueId = candidateId
        if (!explicitUserId) {
          let suffix = 2
          while (store.getUser(uniqueId)) {
            uniqueId = `${candidateId}-${suffix}`
            suffix += 1
          }
        }
        user = store.saveUser({
          id: uniqueId,
          name: displayName,
          rateLimitPerMin: rateLimitPerMin ?? 30,
          dailyQuota: dailyQuota ?? 200,
          maxConcurrentRuns: maxConcurrentRuns ?? 4,
        })
      }
      for (const botId of cleanBotIds) {
        store.grantBot({ userId: user.id, botId })
      }
      const approved = store.approveOAuthRequest({ requestId: cleanReqId, userId: user.id, botIds: cleanBotIds, nowMs: nowMsFn() })
      if (!approved.ok) {
        throw Object.assign(new Error(approved.message), { status: approved.status, code: approved.code })
      }
      return { ok: true, request: approved.request, user: store.getUser(user.id) ?? user, botIds: cleanBotIds }
    },

    async accessRequestDeny({ requestId, reason = '' } = {}) {
      assertLeaseForAdmin(gen, lease, 'edge-admin-access-request-deny')
      const cleanReqId = typeof requestId === 'string' ? requestId.trim() : ''
      if (!cleanReqId) throw Object.assign(new Error('requestId is required.'), { status: 400, code: 'edge/invalid-request' })
      const denied = store.denyOAuthRequest({ requestId: cleanReqId, reason, nowMs: nowMsFn() })
      if (!denied.ok) {
        throw Object.assign(new Error(denied.message), { status: denied.status, code: denied.code })
      }
      return { ok: true, request: denied.request }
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

    async connectInfo({ userId, publicBaseUrl: overrideUrl, lang, buildShortcut } = {}) {
      assertLeaseForAdmin(gen, lease, 'edge-admin-connect-info')
      const fromOverride = overrideUrl !== undefined && overrideUrl !== ''
        ? validateHttpsPublicBaseUrl(overrideUrl)
        : null
      const diskCfg = readGatewayConfig(resolvedConfigPath)
      const effectiveUrl = fromOverride ?? livePublicBaseUrl ?? diskCfg.publicBaseUrl ?? null
      const base = buildConnectInfo({ publicBaseUrl: effectiveUrl, userId, lang })
      if (buildShortcut === true) {
        const built = buildShortcutFile({ publicBaseUrl: effectiveUrl, sign: true })
        return {
          ...base,
          canSignShortcut: true,
          shortcut: {
            filename: built.filename,
            signed: built.signed,
            actionCount: built.actionCount,
            base64: built.bytes.toString('base64'),
          },
        }
      }
      return { ...base, canSignShortcut: canSignShortcut() }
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

    async sendThreadMessage({ threadId, text, attachments, answeredBy, assetDecision } = {}) {
      assertLeaseForAdmin(gen, lease, 'edge-admin-send-thread-message')
      return runs.adminSendMessage({ threadId, text, attachments, answeredBy, assetDecision })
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
    try { instance.attachments?.dispose() } catch (err) {
      warn('edge-gateway: attachments dispose failed: %s', err?.message ?? err)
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
    let attachments = null
    let runs = null
    let server = null
    let unregisterAdmin = null
    try {
      store = createGatewayStore(resolvedDbPath)
      const auth = createGatewayAuth(store, { ...authOptions, trustedProxy: liveTrustedProxy })
      attachments = createAttachmentService({
        store,
        auth,
        backend,
        stagingDir: join(dirname(resolvedDbPath), 'staging'),
        getPublicBaseUrl: () => livePublicBaseUrl,
        warn,
      })
      runs = createRunCoordinator({
        store,
        auth,
        backend,
        attachments,
        lease,
        isActive: isCurrent,
        warn,
      })
      const mcp = createMcpHandler({ store, backend, runs, auth, attachments })
      const oauth = createOAuthHandler({
        store,
        getPublicBaseUrl: () => livePublicBaseUrl,
        getAccessPasscode: () => liveAccessPasscode,
        trustedProxy: liveTrustedProxy,
        ...oauthOptions,
      })
      const handler = createEdgeRequestHandler({
        store,
        auth,
        mcp,
        oauth,
        attachments,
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
        attachments,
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
      try { attachments?.dispose() } catch { /* ignore */ }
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
