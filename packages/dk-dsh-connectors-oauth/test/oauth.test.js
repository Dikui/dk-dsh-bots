import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

import {
  FIXED_CALLBACK_PORT,
  CIMD_CLIENT_ID,
  discover,
  resolveClient,
  beginBrowser,
  exchange,
  invalidGrant,
  refreshTokens,
  originOf,
  tokenEndpointOrigin,
  clientTrustScope,
  clientScopeMatches,
  lockError,
  rediscover,
  deviceBegin,
  devicePoll,
  startRedirectServer,
  parseOAuthCallbackInput,
  createOAuthFlow,
} from '../src/oauth.js'

import {
  escapeHtml,
  preferredCallbackLang,
  renderOAuthCallbackPage,
} from '../src/callback-page.js'

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const PRM_URL = 'https://mcp.example.com/.well-known/oauth-protected-resource'
const AS_ORIGIN = 'https://auth.example.com'

function asMetadata(extra = {}) {
  return {
    issuer: AS_ORIGIN,
    authorization_endpoint: `${AS_ORIGIN}/authorize`,
    token_endpoint: `${AS_ORIGIN}/token`,
    registration_endpoint: `${AS_ORIGIN}/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    ...extra,
  }
}

function discoveryFixture({ asExtra = {}, scope = 'mcp:tools' } = {}) {
  const metadata = asMetadata(asExtra)
  return {
    authorizationServerUrl: AS_ORIGIN,
    resource: 'https://mcp.example.com/mcp',
    resourceMetadata: { resource: 'https://mcp.example.com/mcp', scopes_supported: scope ? scope.split(' ') : undefined },
    scope,
    metadata,
  }
}

test('resolveClient prefers CIMD only on fixed port when AS advertises client_id_metadata_document_supported', async () => {
  let dcrCalled = false
  const fixedUri = `http://127.0.0.1:${FIXED_CALLBACK_PORT}/callback`
  const randomUri = 'http://127.0.0.1:41234/callback'
  const fetchFn = async (_url, init) => {
    dcrCalled = true
    const reqBody = JSON.parse(init.body)
    return jsonResponse({ client_id: 'dcr-client-1', redirect_uris: reqBody.redirect_uris }, 201)
  }
  const d = discoveryFixture({ asExtra: { client_id_metadata_document_supported: true } })
  const fixedRes = await resolveClient(
    { name: 'Custom MCP' },
    d,
    fixedUri,
    true,
    undefined,
    { fetch: fetchFn },
  )
  assert.equal(fixedRes.via, 'cimd')
  assert.equal(fixedRes.clientInformation.client_id, CIMD_CLIENT_ID)
  assert.equal(dcrCalled, false)

  const randomRes = await resolveClient(
    { name: 'Custom MCP' },
    d,
    randomUri,
    false,
    undefined,
    { fetch: fetchFn },
  )
  assert.equal(dcrCalled, true)
  assert.equal(randomRes.via, 'dcr')
  assert.equal(randomRes.clientInformation.client_id, 'dcr-client-1')
})

test('resolveClient falls back from DCR failure to null and reuses stored client_id', async () => {
  const d = discoveryFixture({ asExtra: { client_id_metadata_document_supported: false } })
  const fetchFail = async () => jsonResponse({ error: 'registration_not_allowed' }, 403)

  const missing = await resolveClient(
    { name: 'Custom MCP' },
    d,
    'http://127.0.0.1:41234/callback',
    false,
    undefined,
    { fetch: fetchFail },
  )
  assert.equal(missing, null)

  const supplied = await resolveClient(
    { name: 'Custom MCP' },
    d,
    'http://127.0.0.1:41234/callback',
    false,
    {
      via: 'manual',
      clientId: 'manual-cid',
      clientSecret: 'manual-sec',
      redirectUris: ['http://127.0.0.1:41234/callback'],
      ...clientTrustScope(d),
    },
    { fetch: fetchFail },
  )
  assert.equal(supplied.via, 'manual')
  assert.equal(supplied.clientInformation.client_id, 'manual-cid')
  assert.equal(supplied.clientInformation.client_secret, 'manual-sec')
})

test('beginBrowser computes valid RFC 7636 S256 PKCE verifier/challenge and exchange sends verifier', async () => {
  const d = discoveryFixture({ scope: 'read write' })
  const { url: authUrl, codeVerifier } = await beginBrowser(
    d,
    { client_id: 'cid-pkce' },
    'http://127.0.0.1:38517/callback',
    { state: 'fixed-state-123', scope: 'read write' },
  )

  const parsed = new URL(authUrl)
  assert.equal(parsed.origin, AS_ORIGIN)
  assert.equal(parsed.searchParams.get('client_id'), 'cid-pkce')
  assert.equal(parsed.searchParams.get('state'), 'fixed-state-123')
  assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(parsed.searchParams.get('scope'), 'read write')

  const expectedChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
  assert.equal(parsed.searchParams.get('code_challenge'), expectedChallenge)

  let postedBody
  const tokens = await exchange(
    d,
    { client_id: 'cid-pkce' },
    {
      code: 'auth-code-99',
      codeVerifier,
      redirectUri: 'http://127.0.0.1:38517/callback',
      iss: AS_ORIGIN,
    },
    {
      fetch: async (_url, init) => {
        postedBody = new URLSearchParams(init.body)
        return jsonResponse({ access_token: 'tok-1', refresh_token: 'ref-1', token_type: 'Bearer' })
      },
    },
  )
  assert.equal(tokens.access_token, 'tok-1')
  assert.equal(postedBody.get('grant_type'), 'authorization_code')
  assert.equal(postedBody.get('code'), 'auth-code-99')
  assert.equal(postedBody.get('code_verifier'), codeVerifier)
})

test('exchange rejects missing S256 support and RFC 9207 issuer mismatch', async () => {
  const noPkce = discoveryFixture({ asExtra: { code_challenge_methods_supported: ['plain'] } })
  await assert.rejects(
    () => beginBrowser(noPkce, { client_id: 'cid' }, 'http://127.0.0.1:38517/callback'),
    /does not support code challenge method S256/i,
  )

  const validD = discoveryFixture()
  await assert.rejects(
    () => exchange(
      validD,
      { client_id: 'cid' },
      {
        code: 'c',
        codeVerifier: 'v',
        redirectUri: 'http://127.0.0.1:38517/callback',
        iss: 'https://evil-issuer.example.com',
      },
    ),
    /issuer mismatch/i,
  )
})

test('discover resolves PRM -> AS metadata and validates origin helpers', async () => {
  const fetchFn = async (url) => {
    const u = String(url)
    if (u === 'https://mcp.example.com/mcp') {
      return new Response('Unauthorized', {
        status: 401,
        headers: {
          'www-authenticate': `Bearer resource_metadata="${PRM_URL}"`,
        },
      })
    }
    if (u === PRM_URL) {
      return jsonResponse({
        resource: 'https://mcp.example.com/mcp',
        authorization_servers: [AS_ORIGIN],
        scopes_supported: ['mcp:tools'],
      })
    }
    if (u === `${AS_ORIGIN}/.well-known/oauth-authorization-server`) {
      return jsonResponse(asMetadata())
    }
    return new Response('Not Found', { status: 404 })
  }

  const found = await discover('https://mcp.example.com/mcp', { fetch: fetchFn })
  assert.equal(found.authorizationServerUrl, AS_ORIGIN)
  assert.equal(found.resource, 'https://mcp.example.com/mcp')
  assert.deepEqual(found.resourceMetadata.scopes_supported, ['mcp:tools'])
  assert.equal(found.metadata.token_endpoint, `${AS_ORIGIN}/token`)

  assert.equal(originOf('https://auth.example.com:443/path'), 'https://auth.example.com')
  assert.equal(tokenEndpointOrigin(AS_ORIGIN, { token_endpoint: `${AS_ORIGIN}/token` }), AS_ORIGIN)
  assert.equal(tokenEndpointOrigin(AS_ORIGIN, { token_endpoint: 'http://127.0.0.1/token' }), 'http://127.0.0.1')
})

test('origin/issuer pinning locks client reuse and refreshTokens on mismatch', async () => {
  const d = discoveryFixture()
  const trust = clientTrustScope(d)
  assert.equal(trust.authorizationServerOrigin, AS_ORIGIN)
  assert.equal(trust.issuer, AS_ORIGIN)
  assert.equal(clientScopeMatches({ clientId: 'cid', ...trust }, d), true)
  assert.equal(
    clientScopeMatches({ clientId: 'cid', ...trust, tokenEndpointOrigin: 'https://other.example.com' }, d),
    false,
  )

  const err = lockError()
  assert.equal(err.code, 'oauth-lock')

  await assert.rejects(
    () => refreshTokens(d, { client_id: 'cid' }, 'rt-1', {
      expectedTokenEndpointOrigin: 'https://different.example.com',
    }),
    (e) => e.code === 'oauth-lock',
  )

  const fetchInvalidGrant = async () => jsonResponse({ error: 'invalid_grant' }, 400)
  await assert.rejects(
    () => refreshTokens(d, { client_id: 'cid' }, 'rt-1', { fetch: fetchInvalidGrant }),
    (e) => invalidGrant(e),
  )

  await assert.rejects(
    () => rediscover(
      { authorizationServerUrl: AS_ORIGIN, clientId: 'cid', ...trust },
      {
        fetch: async () => jsonResponse(asMetadata({
          issuer: 'https://evil-as.example.com',
          token_endpoint: 'https://evil-as.example.com/token',
        })),
      },
    ),
    (e) => e.code === 'oauth-lock',
  )
})

test('startRedirectServer captures code/state via loopback HTTP and renders CSP-hardened HTML', async () => {
  let seen
  const srv = await startRedirectServer({
    port: 0,
    allowRandomFallback: false,
    brandName: 'Connector & <Test>',
    onCallback: async (payload) => {
      seen = payload
    },
  })

  try {
    const okRes = await fetch(`${srv.redirectUri}?code=abc123&state=expected-state&iss=https%3A%2F%2Fauth.example.com`)
    const okHtml = await okRes.text()
    assert.equal(okRes.status, 200)
    assert.equal(seen.code, 'abc123')
    assert.equal(seen.state, 'expected-state')
    assert.match(okHtml, /Connector &amp; &lt;Test&gt;/)
    assert.ok(!okHtml.includes('Connector & <Test>'))
    const csp = okRes.headers.get('content-security-policy') || ''
    assert.match(csp, /script-src 'nonce-[^']+'/)
    assert.equal(okRes.headers.get('x-frame-options'), 'DENY')

    const errRes = await fetch(`${srv.redirectUri}?error=access_denied`)
    assert.equal(errRes.status, 200)
    const errHtml = await errRes.text()
    assert.match(errHtml, /Sign-in not completed/i)
  } finally {
    await srv.close()
  }

  assert.equal(escapeHtml('<script>"\'&'), '&lt;script&gt;&quot;&#39;&amp;')
  assert.equal(preferredCallbackLang('zh-CN,zh;q=0.9'), 'zh')
  assert.equal(preferredCallbackLang('en-US,en;q=0.9'), 'en')
  const page = renderOAuthCallbackPage({ ok: false, body: '<bad>', nonce: 'n1', lang: 'en', brandName: 'Acme' })
  assert.match(page, /Acme/)
  assert.match(page, /&lt;bad&gt;/)
})

test('createOAuthFlow executes end-to-end PKCE begin -> redirect callback -> token exchange and device flow', async () => {
  const fetchMock = async (url, init) => {
    const u = String(url)
    if (u === 'https://mcp.example.com/mcp') {
      return new Response('', {
        status: 401,
        headers: { 'www-authenticate': `Bearer resource_metadata="${PRM_URL}"` },
      })
    }
    if (u === PRM_URL) {
      return jsonResponse({ resource: 'https://mcp.example.com/mcp', authorization_servers: [AS_ORIGIN], scopes_supported: ['mcp'] })
    }
    if (u === `${AS_ORIGIN}/.well-known/oauth-authorization-server`) {
      return jsonResponse(asMetadata({ client_id_metadata_document_supported: false }))
    }
    if (u === `${AS_ORIGIN}/register`) {
      const reg = JSON.parse(init.body)
      return jsonResponse({ client_id: 'dcr-flow-cid', redirect_uris: reg.redirect_uris }, 201)
    }
    if (u === `${AS_ORIGIN}/token`) {
      return jsonResponse({ access_token: 'flow-access', refresh_token: 'flow-refresh', token_type: 'Bearer', expires_in: 3600 })
    }
    if (u === 'https://gh.test/device/code') {
      return jsonResponse({ device_code: 'dc-1', user_code: 'ABCD-1234', verification_uri: 'https://gh.test/login/device', interval: 1, expires_in: 60 })
    }
    if (u === 'https://gh.test/token') {
      return jsonResponse({ access_token: 'ghu_123', token_type: 'bearer', scope: 'read:user' })
    }
    return new Response('Not Found', { status: 404 })
  }

  const flow = createOAuthFlow({
    fetch: fetchMock,
    fixedCallbackPort: 0,
    allowRandomFallback: false,
  })

  try {
    const started = await flow.begin('https://mcp.example.com/mcp', { name: 'Demo MCP' })
    assert.equal(started.status, 'pending')
    assert.match(started.url, /^https:\/\/auth\.example\.com\/authorize\?/)

    const authParams = new URL(started.url).searchParams
    const callbackRes = await fetch(`${started.redirectUri}?code=cb-code&state=${encodeURIComponent(authParams.get('state'))}`)
    assert.equal(callbackRes.status, 200)

    const result = await started.waitForCompletion()
    assert.equal(result.tokens.access_token, 'flow-access')
    assert.equal(result.client.clientId, 'dcr-flow-cid')
    assert.equal(result.oauthPin.authorizationServerUrl, AS_ORIGIN)

    const parsedManual = parseOAuthCallbackInput('https://localhost/callback?code=c2&state=s2', 's2')
    assert.equal(parsedManual.code, 'c2')
    assert.equal(parsedManual.state, 's2')
    assert.throws(() => parseOAuthCallbackInput('https://localhost/callback?code=c2&state=wrong', 's2'), /state mismatch/i)

    const dev = await deviceBegin('gh-cid', 'read:user', {
      fetch: fetchMock,
      endpoints: { deviceCode: 'https://gh.test/device/code' },
    })
    assert.equal(dev.userCode, 'ABCD-1234')
    const devTokens = await devicePoll('gh-cid', dev, {
      fetch: fetchMock,
      endpoints: { accessToken: 'https://gh.test/token' },
    })
    assert.equal(devTokens.state, 'done')
    assert.equal(devTokens.token, 'ghu_123')
  } finally {
    await flow.close()
  }
})
