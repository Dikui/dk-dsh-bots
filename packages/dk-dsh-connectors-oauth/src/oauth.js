// OAuth sign-in for connectors, on the official MCP SDK auth helpers. Discovery:
// an unauthenticated request → 401 WWW-Authenticate → protected-resource
// metadata (well-known fallback; AS metadata on the MCP origin for older
// servers) → AS metadata. Client: catalog → CIMD → DCR → needs-client.
// Loaded on the first OAuth call so plugin startup does not pull in the MCP SDK
// when no OAuth connector runs.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { preferredCallbackLang, sendOAuthCallbackPage } from './callback-page.js'

let mcpClient
const loadMcpClient = () => (mcpClient ??= import('@modelcontextprotocol/client'))

const TIMEOUT_MS = 20_000
// The loopback port the client-metadata document at this address may name.
export const FIXED_CALLBACK_PORT = 38517
export const CIMD_CLIENT_ID = 'https://dsbot.app/oauth/client.json'

const timed = (request = fetch) => (url, init) => request(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(TIMEOUT_MS) })

const timingSafeTextEqual = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB)
}

// Strict issuer validation runs first. Some real authorization servers publish a
// mismatched issuer in otherwise valid metadata; only that concrete SDK failure
// uses its narrow skip flag, while schema parsing and every other check still run.
const authorizationServerMetadata = async (authorizationServerUrl, send) => {
  const { discoverAuthorizationServerMetadata, IssuerMismatchError } = await loadMcpClient()
  try {
    return await discoverAuthorizationServerMetadata(authorizationServerUrl, { fetchFn: send })
  } catch (error) {
    if (!(error instanceof IssuerMismatchError) || error.kind !== 'metadata') return undefined
    return discoverAuthorizationServerMetadata(authorizationServerUrl, { fetchFn: send, skipIssuerValidation: true }).catch(() => undefined)
  }
}

const https = (url, what) => {
  if (!/^https:\/\//i.test(String(url))) throw new Error(`${what} addresses must start with https://`)
}

// Probes the MCP server and resolves the authorization server and its metadata.
export async function discover(serverUrl, { fetch: request = fetch, originFallback = true } = {}) {
  const {
    discoverOAuthProtectedResourceMetadata,
    extractWWWAuthenticateParams,
  } = await loadMcpClient()
  const send = timed(request)
  https(serverUrl, 'Connector')
  let challenge = {}
  try {
    const probe = await send(serverUrl, { method: 'POST', headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' }, body: '{}' })
    if (probe.status === 401 || probe.status === 403) challenge = extractWWWAuthenticateParams(probe)
  } catch { /* discovery below still tries the well-known paths */ }
  let resourceMetadata
  try {
    resourceMetadata = await discoverOAuthProtectedResourceMetadata(serverUrl, { resourceMetadataUrl: challenge.resourceMetadataUrl }, send)
  } catch { resourceMetadata = undefined }
  // Older servers publish AS metadata on the MCP origin with no protected-resource doc.
  const asUrl = resourceMetadata?.authorization_servers?.[0] ?? (originFallback ? new URL(serverUrl).origin : serverUrl)
  const metadata = await authorizationServerMetadata(asUrl, send)
  const scope = challenge.scope ?? resourceMetadata?.scopes_supported?.join(' ')
  return {
    authorizationServerUrl: String(asUrl),
    metadata,
    resourceMetadata,
    scope,
    // RFC 8707: the resource parameter always goes out; the PRM's own id wins.
    resource: resourceMetadata?.resource ?? String(serverUrl),
  }
}

// Picks how this attempt identifies itself to the AS. Returns {clientInformation,
// via, store} or null when nothing works — the row then shows the client form.
// `stored` is the client state saved last time; `persist` writes DCR results.
export async function resolveClient(entry, discovery, redirectUri, fixedPort, stored, { fetch: request = fetch, persist, cimdClientId = CIMD_CLIENT_ID, clientName = 'DS Bot' } = {}) {
  const catalogClient = entry?.auth?.client?.id
  if (catalogClient) return { via: 'catalog', clientInformation: { client_id: catalogClient } }
  if (stored?.clientId) {
    const expired = Number.isFinite(stored.secretExpiresAt) && stored.secretExpiresAt * 1000 <= Date.now()
    const uriMissing = Array.isArray(stored.redirectUris) && !stored.redirectUris.includes(redirectUri)
    // A stored CIMD client still needs the fixed port its document names and AS support;
    // any other stored client must match the discovered trust scope so a client_secret
    // never travels to a different issuer or token endpoint origin.
    const scopeOk = stored.via === 'cimd'
      ? fixedPort && discovery.metadata?.client_id_metadata_document_supported === true
      : clientScopeMatches(stored, discovery)
    const usable = !expired && !uriMissing && scopeOk
    // A confidential client signs the token request with its secret, whether it was
    // registered (DCR) or typed in by hand: without it the AS answers bad_client_secret.
    // A CIMD client is public, so a secret left behind by an earlier DCR client must not
    // travel with it.
    const secret = stored.via !== 'cimd' && stored.clientSecret ? { client_secret: stored.clientSecret } : {}
    if (usable) return { via: stored.via, clientInformation: { client_id: stored.clientId, ...secret } }
  }
  const metadata = discovery.metadata
  if (metadata?.client_id_metadata_document_supported === true && fixedPort) {
    return { via: 'cimd', clientInformation: { client_id: cimdClientId } }
  }
  if (typeof metadata?.registration_endpoint === 'string') {
    const { registerClient } = await loadMcpClient()
    const clientMetadata = {
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }
    let full
    try {
      full = await registerClient(discovery.authorizationServerUrl, { metadata, clientMetadata, scope: discovery.scope, fetchFn: timed(request) })
    } catch (error) {
      // An authorization server may refuse RFC 7591 registration outright (Figma
      // does). The row then asks for the client ID of an app the user registered,
      // instead of ending the sign-in on the server's rejection; a network failure
      // still surfaces, because that is not a client we can work around.
      if (typeof error?.status !== 'number') throw error
      return null
    }
    const info = {
      via: 'dcr',
      clientId: full.client_id,
      clientSecret: full.client_secret,
      redirectUris: full.redirect_uris ?? [redirectUri],
      secretExpiresAt: full.client_secret_expires_at,
      ...clientTrustScope(discovery),
    }
    await persist?.(info)
    return { via: 'dcr', clientInformation: { client_id: full.client_id, ...(full.client_secret ? { client_secret: full.client_secret } : {}) } }
  }
  return null
}

// Browser PKCE: the SDK makes the S256 verifier and the URL.
export async function beginBrowser(discovery, clientInformation, redirectUri, { state, scope } = {}) {
  const { startAuthorization } = await loadMcpClient()
  const { authorizationUrl, codeVerifier } = await startAuthorization(discovery.authorizationServerUrl, {
    metadata: discovery.metadata,
    clientInformation,
    redirectUrl: redirectUri,
    scope: scope ?? discovery.scope,
    state,
    resource: discovery.resource,
  })
  return { url: String(authorizationUrl), codeVerifier }
}

export async function exchange(discovery, clientInformation, { code, codeVerifier, redirectUri, iss }, { fetch: request = fetch } = {}) {
  const { exchangeAuthorization } = await loadMcpClient()
  return exchangeAuthorization(discovery.authorizationServerUrl, {
    metadata: discovery.metadata,
    clientInformation,
    authorizationCode: code,
    iss,
    codeVerifier,
    redirectUri,
    resource: discovery.resource,
    fetchFn: timed(request),
  })
}

const invalidGrant = (error) => {
  for (const field of [error?.error, error?.code, error?.name]) {
    if (typeof field === 'string' && /invalid_grant/i.test(field)) return true
  }
  return /invalid_grant/i.test(String(error?.message ?? error))
}
export { invalidGrant }

export async function refreshTokens(discovery, clientInformation, refreshToken, { scope, expectedTokenEndpointOrigin, fetch: request = fetch } = {}) {
  // Defense-in-depth: verify the exact token endpoint origin the SDK will post
  // to right before any refresh_token or client_secret leaves the process.
  const actualOrigin = tokenEndpointOrigin(discovery?.authorizationServerUrl, discovery?.metadata)
  const allowedOrigin = typeof expectedTokenEndpointOrigin === 'string' && expectedTokenEndpointOrigin !== ''
    ? expectedTokenEndpointOrigin
    : typeof discovery?.tokenEndpointOrigin === 'string' && discovery.tokenEndpointOrigin !== ''
      ? discovery.tokenEndpointOrigin
      : originOf(discovery?.authorizationServerUrl)
  if (actualOrigin === undefined || allowedOrigin === undefined || actualOrigin !== allowedOrigin) {
    throw lockError()
  }
  const { refreshAuthorization } = await loadMcpClient()
  return refreshAuthorization(discovery.authorizationServerUrl, {
    metadata: discovery.metadata,
    clientInformation,
    refreshToken,
    scope: scope ?? discovery.scope,
    resource: discovery.resource,
    fetchFn: timed(request),
  })
}

export const originOf = (url) => {
  if (typeof url !== 'string' || url === '') return undefined
  try { return new URL(url).origin } catch { return undefined }
}

// Where the SDK sends the token request — the only traffic carrying the
// refresh token and client secret. `metadata.token_endpoint` wins and the SDK
// defaults to `/token` on the authorization server.
export const tokenEndpointOrigin = (authorizationServerUrl, metadata) => {
  try {
    const endpoint = metadata?.token_endpoint !== undefined
      ? metadata.token_endpoint
      : new URL('/token', authorizationServerUrl)
    return new URL(endpoint).origin
  } catch {
    return undefined
  }
}

// The SDK's issuer comparison: exact, tolerating one trailing slash either way.
const issuersMatch = (a, b) => typeof a === 'string' && typeof b === 'string' && (a === b || (a.endsWith('/') && a.slice(0, -1) === b) || (b.endsWith('/') && b.slice(0, -1) === a))

export const clientTrustScope = (discovery) => {
  const authorizationServerOrigin = originOf(discovery?.authorizationServerUrl)
  const tokenOrigin = tokenEndpointOrigin(discovery?.authorizationServerUrl, discovery?.metadata)
  const issuer = typeof discovery?.metadata?.issuer === 'string' && discovery.metadata.issuer !== ''
    ? discovery.metadata.issuer
    : undefined
  return {
    ...(authorizationServerOrigin !== undefined ? { authorizationServerOrigin } : {}),
    ...(issuer !== undefined ? { issuer } : {}),
    ...(tokenOrigin !== undefined ? { tokenEndpointOrigin: tokenOrigin } : {}),
  }
}

export const clientScopeMatches = (stored, discovery) => {
  const current = clientTrustScope(discovery)
  if (current.authorizationServerOrigin === undefined || current.tokenEndpointOrigin === undefined) return false
  const hasAsOrigin = typeof stored?.authorizationServerOrigin === 'string' && stored.authorizationServerOrigin !== ''
  const hasIssuer = typeof stored?.issuer === 'string' && stored.issuer !== ''
  const hasTokenOrigin = typeof stored?.tokenEndpointOrigin === 'string' && stored.tokenEndpointOrigin !== ''
  if (!hasAsOrigin && !hasIssuer && !hasTokenOrigin) {
    // Any confidential client (DCR or manual) without a recorded trust scope
    // cannot prove its client_secret belongs to this authorization server.
    if (typeof stored?.clientSecret === 'string' && stored.clientSecret !== '') return false
    return true
  }
  if (hasAsOrigin && stored.authorizationServerOrigin !== current.authorizationServerOrigin) return false
  if (hasTokenOrigin && stored.tokenEndpointOrigin !== current.tokenEndpointOrigin) return false
  if (hasIssuer && !issuersMatch(current.issuer, stored.issuer)) return false
  if (!hasTokenOrigin && hasAsOrigin && current.tokenEndpointOrigin !== stored.authorizationServerOrigin) return false
  return true
}

// Fail-closed: a connected row's refresh must never carry the refresh token or
// client secret to an origin or issuer the sign-in did not establish.
export const lockError = () => {
  const error = new Error('The service changed its sign-in server identity. Tokens were not sent. Connect the service again.')
  error.code = 'oauth-lock'
  return error
}

const discoveryError = () => {
  const error = new Error('Could not verify the sign-in server metadata. Tokens were not sent.')
  error.code = 'oauth-discovery'
  return error
}

// Re-discovers AS metadata for a stored authorization server (after a restart).
export async function rediscover(stored, { fetch: request = fetch } = {}) {
  const asOrigin = originOf(stored?.authorizationServerUrl)
  const hasIssuerPin = typeof stored?.issuer === 'string' && stored.issuer !== ''
  const hasOriginPin = typeof stored?.tokenEndpointOrigin === 'string' && stored.tokenEndpointOrigin !== ''
  const pinned = hasIssuerPin || hasOriginPin
  const expectedOrigin = hasOriginPin ? stored.tokenEndpointOrigin : asOrigin
  if (asOrigin === undefined || expectedOrigin === undefined) throw lockError()

  const send = timed(request)
  const metadata = await authorizationServerMetadata(stored.authorizationServerUrl, send)
  if (metadata === undefined) {
    if (pinned) throw discoveryError()
    return {
      authorizationServerUrl: stored.authorizationServerUrl,
      metadata: undefined,
      resource: stored.resource,
      scope: stored.scope,
      tokenEndpointOrigin: expectedOrigin,
    }
  }
  const endpointOrigin = tokenEndpointOrigin(stored.authorizationServerUrl, metadata)
  if (endpointOrigin === undefined || endpointOrigin !== expectedOrigin) throw lockError()
  if (hasIssuerPin && !issuersMatch(metadata.issuer, stored.issuer)) throw lockError()
  if (hasOriginPin && (typeof metadata.token_endpoint !== 'string' || metadata.token_endpoint === '')) throw lockError()
  return {
    authorizationServerUrl: stored.authorizationServerUrl,
    metadata,
    resource: stored.resource,
    scope: stored.scope,
    tokenEndpointOrigin: expectedOrigin,
  }
}

// --- Loopback OAuth redirect server -------------------------------------

// Drains an active callback response cleanly before forcing any lingering
// keep-alive sockets closed so browsers never hit a TCP RST on redirect.
export const closeCallbackServer = (listener, { response } = {}) => new Promise((resolve) => {
  if (listener?.listening !== true) { resolve(); return }
  const forceCloseSockets = () => {
    for (const socket of listener.loopbackSockets ?? []) socket.destroy()
    listener.loopbackSockets?.clear()
  }
  if (!response) {
    forceCloseSockets()
    try { listener.close(() => resolve()) } catch { resolve() }
    return
  }
  let settled = false
  let grace = null
  const done = () => {
    if (settled) return
    settled = true
    if (grace !== null) clearTimeout(grace)
    resolve()
  }
  try { listener.close(done) } catch { done(); return }
  listener.closeIdleConnections?.()
  let scheduled = false
  const scheduleForce = () => {
    if (scheduled || settled) return
    scheduled = true
    grace = setTimeout(() => {
      forceCloseSockets()
      done()
    }, 250)
    grace.unref?.()
  }
  if (!response.writableFinished && !response.destroyed) {
    response.once('finish', scheduleForce)
    response.once('close', scheduleForce)
  } else {
    scheduleForce()
  }
})

export async function startRedirectServer({
  onCallback,
  port = FIXED_CALLBACK_PORT,
  allowRandomFallback = true,
  callbackPath = '/callback',
  brandName = 'DS Bot',
  warn = () => {},
} = {}) {
  let boundPort = port
  const listener = createServer((req, res) => {
    req.on('error', () => res.destroy())
    res.on('error', () => req.destroy())
    const lang = preferredCallbackLang(req.headers['accept-language'])
    if (req.method !== 'GET') {
      sendOAuthCallbackPage(res, {
        status: 405,
        ok: false,
        title: lang === 'zh' ? '请求方式不支持' : 'Method not allowed',
        body: lang === 'zh' ? '仅接受 GET 回调请求。' : 'Only GET callbacks are accepted.',
        lang,
        brandName,
        closeConnection: true,
      })
      return
    }
    const hostHeader = String(req.headers?.host ?? '').toLowerCase()
    if (hostHeader !== '' && hostHeader !== `127.0.0.1:${boundPort}` && hostHeader !== `localhost:${boundPort}`) {
      sendOAuthCallbackPage(res, {
        status: 403,
        ok: false,
        title: lang === 'zh' ? '主机校验失败' : 'Invalid host',
        body: lang === 'zh' ? '回调主机不匹配。' : 'Unexpected callback host.',
        lang,
        brandName,
        closeConnection: true,
      })
      return
    }
    let url
    try { url = new URL(req.url ?? '/', `http://127.0.0.1:${boundPort}`) } catch { res.writeHead(400); res.end(); return }
    if (url.pathname !== callbackPath) { res.writeHead(404); res.end(); return }
    const failed = Boolean(url.searchParams.get('error')) || !url.searchParams.get('code')
    sendOAuthCallbackPage(res, {
      status: 200,
      ok: !failed,
      title: failed
        ? (lang === 'zh' ? '未完成登录' : 'Sign-in not completed')
        : (lang === 'zh' ? `已登录 ${brandName}` : 'Signed in'),
      body: lang === 'zh'
        ? `你可以关闭此标签页并返回 ${brandName}。`
        : `You can close this tab and return to ${brandName}.`,
      lang,
      brandName,
      closeConnection: true,
    })
    if (typeof onCallback === 'function') {
      void Promise.resolve(onCallback({
        code: url.searchParams.get('code'),
        state: url.searchParams.get('state'),
        iss: url.searchParams.get('iss'),
        error: url.searchParams.get('error'),
        errorDescription: url.searchParams.get('error_description'),
        response: res,
      })).catch(error => warn('connector oauth callback failed: %s', error?.message ?? String(error)))
    }
  })
  const sockets = new Set()
  listener.loopbackSockets = sockets
  listener.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  listener.on('error', (error) => {
    if (listener.listening) warn('connector oauth listener failed: %s', error?.code ?? 'error')
  })
  const bind = targetPort => new Promise((resolve, reject) => {
    const onError = (error) => { listener.off('listening', onOk); reject(error) }
    const onOk = () => { listener.off('error', onError); resolve() }
    listener.once('error', onError)
    listener.once('listening', onOk)
    listener.listen(targetPort, '127.0.0.1')
  })
  let fixed = false
  try {
    await bind(port)
    boundPort = listener.address().port
    fixed = port !== 0 && boundPort === port
  } catch (error) {
    if (!allowRandomFallback || port === 0) {
      await closeCallbackServer(listener)
      throw error
    }
    await bind(0)
    boundPort = listener.address().port
    fixed = false
  }
  return {
    listener,
    port: boundPort,
    fixed,
    redirectUri: `http://127.0.0.1:${boundPort}${callbackPath}`,
    close: opts => closeCallbackServer(listener, opts),
  }
}

export function parseOAuthCallbackInput(rawInput, expectedState) {
  const input = String(rawInput ?? '').trim()
  if (input === '') throw new Error('Paste the address or the code')
  let code = input
  let iss
  if (/^https?:\/\//i.test(input)) {
    const url = new URL(input)
    const err = url.searchParams.get('error')
    if (err) throw new Error(url.searchParams.get('error_description') ?? err)
    code = url.searchParams.get('code') ?? ''
    const stateParam = url.searchParams.get('state')
    iss = url.searchParams.get('iss') ?? undefined
    if (expectedState !== undefined && !timingSafeTextEqual(stateParam ?? '', expectedState)) {
      throw new Error('This address is not from this sign-in attempt (state mismatch). Copy the whole address again.')
    }
  }
  if (code === '') throw new Error('The address has no code')
  return { code, state: expectedState, iss }
}

// --- High-level standalone OAuth flow manager ---------------------------

export function createOAuthFlow({
  cimdClientId = CIMD_CLIENT_ID,
  clientName = 'DS Bot',
  fixedCallbackPort = FIXED_CALLBACK_PORT,
  allowRandomFallback = true,
  fetch: request = fetch,
  brandName = 'DS Bot',
  timeoutMs = 10 * 60_000,
  warn = () => {},
} = {}) {
  const activeAttempts = new Set()

  async function begin(urlOrOptions = {}, entryArg) {
    const opts = typeof urlOrOptions === 'string'
      ? { serverUrl: urlOrOptions, ...(entryArg && typeof entryArg === 'object' ? entryArg : {}) }
      : (urlOrOptions ?? {})
    const {
      entry = {},
      serverUrl,
      storedClient,
      manualClient,
      originFallback = true,
      scope,
      persistClient,
    } = opts
    const targetUrl = serverUrl ?? entry?.remote?.url ?? opts.remote?.url
    if (typeof targetUrl !== 'string' || targetUrl === '') {
      throw new Error('This connector has no server address')
    }
    https(targetUrl, 'Connector')
    const discovery = await discover(targetUrl, { fetch: request, originFallback })
    if (discovery.metadata === undefined) {
      throw new Error('This service does not publish OAuth sign-in metadata')
    }

    let settled = false
    let closed = false
    let resolveDone
    let rejectDone
    const completion = new Promise((resolve, reject) => {
      resolveDone = resolve
      rejectDone = reject
    })
    completion.catch(() => {})

    const attempt = {
      kind: undefined,
      discovery,
      redirectUri: '',
      fixed: false,
      state: undefined,
      codeVerifier: undefined,
      clientInformation: undefined,
      pendingClient: undefined,
      timer: undefined,
      server: undefined,
      async cancel(reason = new Error('OAuth sign-in canceled')) {
        if (closed) return
        closed = true
        activeAttempts.delete(attempt)
        if (attempt.timer !== undefined) clearTimeout(attempt.timer)
        await attempt.server?.close?.()
        if (!settled) {
          settled = true
          rejectDone(reason)
        }
      },
      waitForCompletion() {
        return completion
      },
      async completeCallback(result) {
        if (closed) throw new Error('OAuth sign-in is closed')
        if (attempt.kind !== 'browser') throw new Error('No sign-in is waiting')
        try {
          let payload = result
          if (typeof result?.input === 'string') {
            payload = parseOAuthCallbackInput(result.input, attempt.state)
          }
          if (payload?.error !== null && payload?.error !== undefined) {
            throw new Error(payload.errorDescription ?? payload.error)
          }
          if (!timingSafeTextEqual(payload?.state ?? '', attempt.state)) {
            throw new Error('The sign-in answer did not match this attempt (state mismatch). Try again.')
          }
          const tokens = await exchange(
            discovery,
            attempt.clientInformation,
            {
              code: payload.code,
              codeVerifier: attempt.codeVerifier,
              redirectUri: attempt.redirectUri,
              iss: payload.iss ?? undefined,
            },
            { fetch: request },
          )
          const oauthPin = {
            authorizationServerUrl: discovery.authorizationServerUrl,
            resource: discovery.resource,
            scope: scope ?? discovery.scope,
            issuer: typeof discovery.metadata?.issuer === 'string' ? discovery.metadata.issuer : undefined,
            tokenEndpointOrigin: tokenEndpointOrigin(discovery.authorizationServerUrl, discovery.metadata),
          }
          const output = { tokens, oauthPin, client: attempt.pendingClient, via: attempt.pendingClient?.via }
          closed = true
          activeAttempts.delete(attempt)
          if (attempt.timer !== undefined) clearTimeout(attempt.timer)
          await attempt.server?.close?.({ response: payload?.response })
          if (!settled) {
            settled = true
            resolveDone(output)
          }
          return output
        } catch (error) {
          closed = true
          activeAttempts.delete(attempt)
          if (attempt.timer !== undefined) clearTimeout(attempt.timer)
          await attempt.server?.close?.({ response: result?.response })
          if (!settled) {
            settled = true
            rejectDone(error)
          }
          throw error
        }
      },
    }

    const server = await startRedirectServer({
      port: fixedCallbackPort,
      allowRandomFallback,
      brandName,
      warn,
      onCallback: async (cb) => {
        if (attempt.kind !== 'browser' || closed) return
        try {
          await attempt.completeCallback(cb)
        } catch {
          // Rejection propagates through waitForCompletion().
        }
      },
    })
    attempt.server = server
    attempt.redirectUri = server.redirectUri
    attempt.fixed = server.fixed
    activeAttempts.add(attempt)

    const startWithClient = async (explicit) => {
      let registeredClient
      const resolved = await resolveClient(
        entry,
        discovery,
        server.redirectUri,
        server.fixed,
        explicit ?? storedClient,
        {
          fetch: request,
          cimdClientId,
          clientName,
          persist: async (info) => {
            registeredClient = info
            await persistClient?.(info)
          },
        },
      )
      if (resolved === null) {
        if (attempt.timer !== undefined) clearTimeout(attempt.timer)
        attempt.timer = setTimeout(() => void attempt.cancel(new Error('Sign-in timed out')), timeoutMs)
        attempt.timer.unref?.()
        attempt.kind = 'needs-client'
        return {
          status: 'needs-client',
          redirectUri: server.redirectUri,
          fixed: server.fixed,
          discovery,
          supplyClient: async ({ clientId, clientSecret } = {}) => {
            const id = String(clientId ?? '').trim()
            if (id === '') throw new Error('Enter the client ID')
            const secret = typeof clientSecret === 'string' && clientSecret.trim() !== '' ? clientSecret.trim() : undefined
            const manual = {
              via: 'manual',
              clientId: id,
              ...(secret !== undefined ? { clientSecret: secret } : {}),
              ...clientTrustScope(discovery),
            }
            return startWithClient(manual)
          },
          cancel: reason => attempt.cancel(reason),
        }
      }
      const trustScope = clientTrustScope(discovery)
      const pendingClient = registeredClient ?? (resolved.via === 'dcr' && (explicit ?? storedClient) !== undefined
        ? {
          ...(explicit ?? storedClient),
          ...trustScope,
          via: 'dcr',
          clientId: resolved.clientInformation.client_id,
          ...(resolved.clientInformation.client_secret !== undefined ? { clientSecret: resolved.clientInformation.client_secret } : {}),
        }
        : {
          via: resolved.via,
          clientId: resolved.clientInformation.client_id,
          ...(resolved.via !== 'cimd' && resolved.via !== 'catalog' && resolved.clientInformation.client_secret !== undefined ? { clientSecret: resolved.clientInformation.client_secret } : {}),
          ...trustScope,
        })
      const stateParam = randomBytes(16).toString('base64url')
      const { url, codeVerifier } = await beginBrowser(discovery, resolved.clientInformation, server.redirectUri, { state: stateParam, scope })
      if (attempt.timer !== undefined) clearTimeout(attempt.timer)
      attempt.timer = setTimeout(() => void attempt.cancel(new Error('Sign-in timed out')), timeoutMs)
      attempt.timer.unref?.()
      attempt.kind = 'browser'
      attempt.state = stateParam
      attempt.codeVerifier = codeVerifier
      attempt.clientInformation = resolved.clientInformation
      attempt.pendingClient = pendingClient
      return {
        status: 'pending',
        url,
        redirectUri: server.redirectUri,
        fixed: server.fixed,
        state: stateParam,
        via: resolved.via,
        discovery,
        clientInformation: resolved.clientInformation,
        pendingClient,
        waitForCompletion: () => attempt.waitForCompletion(),
        completeCallback: params => attempt.completeCallback(params),
        cancel: reason => attempt.cancel(reason),
      }
    }

    try {
      const manual = manualClient?.clientId
        ? {
          via: 'manual',
          clientId: String(manualClient.clientId).trim(),
          ...(manualClient.clientSecret ? { clientSecret: String(manualClient.clientSecret).trim() } : {}),
          ...clientTrustScope(discovery),
        }
        : undefined
      return await startWithClient(manual)
    } catch (error) {
      await attempt.cancel(error)
      throw error
    }
  }

  async function refresh({ storedOauth, storedClient, refreshToken, scope, catalogClientId } = {}) {
    if (typeof refreshToken !== 'string' || refreshToken === '') {
      throw Object.assign(new Error('Missing refresh token'), { code: 'oauth-missing-refresh' })
    }
    const discovery = await rediscover(storedOauth, { fetch: request })
    const via = storedClient?.via
    const clientId = via === 'catalog'
      ? catalogClientId
      : via === 'cimd'
        ? cimdClientId
        : storedClient?.clientId ?? (discovery.metadata?.client_id_metadata_document_supported === true ? cimdClientId : undefined)
    const clientVia = via ?? (storedClient?.clientId ? 'manual' : 'cimd')
    if (clientId === undefined) {
      throw Object.assign(new Error('No OAuth client available for token refresh'), { code: 'oauth-no-client' })
    }
    const secret = clientVia !== 'cimd' && clientVia !== 'catalog' ? storedClient?.clientSecret : undefined
    const storedForScope = storedClient !== undefined
      ? { ...storedClient, ...(secret !== undefined ? { clientSecret: secret } : {}) }
      : undefined
    if (storedForScope !== undefined && clientVia !== 'cimd' && clientVia !== 'catalog' && !clientScopeMatches(storedForScope, discovery)) {
      throw lockError()
    }
    const clientInformation = { client_id: clientId, ...(secret !== undefined ? { client_secret: secret } : {}) }
    return refreshTokens(discovery, clientInformation, refreshToken, {
      scope: scope ?? storedOauth?.scope,
      expectedTokenEndpointOrigin: storedOauth?.tokenEndpointOrigin ?? originOf(storedOauth?.authorizationServerUrl),
      fetch: request,
    })
  }

  return {
    FIXED_CALLBACK_PORT,
    CIMD_CLIENT_ID: cimdClientId,
    discover: (serverUrl, opts) => discover(serverUrl, { fetch: request, ...opts }),
    resolveClient: (entry, discovery, redirectUri, fixedPort, stored, opts) =>
      resolveClient(entry, discovery, redirectUri, fixedPort, stored, { fetch: request, cimdClientId, clientName, ...opts }),
    beginBrowser,
    exchange: (discovery, clientInfo, params, opts) => exchange(discovery, clientInfo, params, { fetch: request, ...opts }),
    refreshTokens: (discovery, clientInfo, refreshToken, opts) => refreshTokens(discovery, clientInfo, refreshToken, { fetch: request, ...opts }),
    rediscover: (stored, opts) => rediscover(stored, { fetch: request, ...opts }),
    deviceBegin: (clientId, scope, opts) => deviceBegin(clientId, scope, { fetch: request, ...opts }),
    devicePoll: (clientId, device, opts) => devicePoll(clientId, device, { fetch: request, ...opts }),
    begin,
    refresh,
    async close() {
      await Promise.allSettled([...activeAttempts].map(attempt => attempt.cancel(new Error('OAuth flow closed'))))
    },
  }
}

// --- GitHub device flow -------------------------------------------------

const post = async (send, url, params) => {
  const response = await send(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
  })
  const body = await response.json().catch(() => ({}))
  return { status: response.status, body }
}

export async function deviceBegin(clientId, scope, { fetch: request = fetch, endpoints } = {}) {
  const send = timed(request)
  const codeUrl = endpoints?.deviceCode ?? 'https://github.com/login/device/code'
  const { status, body } = await post(send, codeUrl, { client_id: clientId, ...(scope ? { scope } : {}) })
  if (status !== 200 || typeof body.device_code !== 'string') throw new Error(body.error_description ?? `Device sign-in was refused (${status})`)
  return {
    deviceCode: body.device_code,
    userCode: body.user_code,
    verificationUri: body.verification_uri ?? 'https://github.com/login/device',
    interval: Number(body.interval) || 5,
    expiresAt: Date.now() + (Number(body.expires_in) || 900) * 1000,
  }
}

// One poll step. Returns {state:'pending'|'slow_down'|'done'|'error', ...}.
export async function devicePoll(clientId, device, { fetch: request = fetch, endpoints } = {}) {
  const send = timed(request)
  const tokenUrl = endpoints?.accessToken ?? 'https://github.com/login/oauth/access_token'
  const { status, body } = await post(send, tokenUrl, {
    client_id: clientId,
    device_code: device.deviceCode,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  })
  if (status === 200 && typeof body.access_token === 'string') return { state: 'done', token: body.access_token, refreshToken: body.refresh_token, expiresIn: body.expires_in }
  const error = body.error
  if (error === 'authorization_pending') return { state: 'pending' }
  if (error === 'slow_down') return { state: 'slow_down' }
  return { state: 'error', error: body.error_description ?? error ?? `Sign-in failed (${status})` }
}
