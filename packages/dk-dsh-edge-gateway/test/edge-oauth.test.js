import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createEdgeGatewayServer } from '../src/server.js'

function makePkcePair() {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url')
  return { verifier, challenge }
}

function makeFakeBackend() {
  const lease = Object.freeze({ access: 'locked', epoch: 1, serial: 1 })
  let admin = null
  const bots = [
    { id: 'main', name: 'Chief', role: 'Lead', isMain: true, externalAccess: false },
    { id: 'front', name: '对外入口', role: 'Front Door', isMain: false, externalAccess: true },
    { id: 'hidden', name: 'Asset Manager', role: 'Internal', isMain: false, externalAccess: false },
  ]
  return {
    backend: {
      apiVersion: 2,
      ensureLoaded: async () => {},
      acquireWriteLease: async () => lease,
      getWriteLease: () => lease,
      assertWriteLease: () => {},
      onWriteLeaseChanged: () => () => {},
      listBots: async () => bots,
      getBot: async id => bots.find(b => b.id === id) ?? null,
      registerEdgeAdmin: (ctrl) => { admin = ctrl; return () => { admin = null } },
      subscribe: () => () => {},
    },
    getAdmin: () => admin,
  }
}

function extractHidden(html, name) {
  const re = new RegExp(`name="${name}"\\s+value="([^"]*)"`)
  const m = re.exec(html)
  return m ? m[1] : ''
}

function extractPollBody(html) {
  const m = /const body = (\{[^;]+\});/.exec(html)
  assert.ok(m, 'waiting page must embed poll body')
  return JSON.parse(m[1])
}

async function startGateway(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dke-oauth-'))
  const dbPath = join(dir, 'gateway.sqlite')
  const configPath = join(dir, 'config.json')
  const fake = makeFakeBackend()
  let clock = opts.startClock ?? 1_700_000_000_000
  const gw = createEdgeGatewayServer({
    dbPath,
    configPath,
    backend: fake.backend,
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: opts.publicBaseUrl ?? 'https://bot.example.com',
    accessPasscode: opts.accessPasscode ?? null,
    trustedProxy: opts.trustedProxy ?? true,
    oauthOptions: {
      now: () => clock,
      ...(opts.oauthOptions ?? {}),
    },
  })
  const port = await gw.start(fake.backend.getWriteLease())
  const base = `http://127.0.0.1:${port}`
  t.after(async () => {
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    gw,
    base,
    admin: fake.getAdmin(),
    advance: (ms) => { clock += ms },
  }
}

async function registerClient(base, redirectUri = 'http://127.0.0.1:45678/callback', clientName = 'Claude Code') {
  const res = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri] }),
  })
  assert.equal(res.status, 201)
  return res.json()
}

async function openAuthorize(base, { clientId, redirectUri, challenge, state = 'xyz-state', resource = 'https://bot.example.com/mcp' }) {
  const url = new URL(`${base}/oauth/authorize`)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('code_challenge', challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('state', state)
  if (resource) url.searchParams.set('resource', resource)
  const res = await fetch(url)
  const html = await res.text()
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]
  return { res, html, cookie, csrf: extractHidden(html, 'csrf_token') }
}

test('full MCP OAuth 2.1 flow with passcode, Desktop approval, PKCE S256, initialize.instructions, replay revocation, and token revoke', async (t) => {
  const { base, admin } = await startGateway(t, { accessPasscode: 'PASS99' })

  // 1. Unauthenticated /mcp returns 401 with RFC 9728 WWW-Authenticate header.
  const unauth = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  })
  assert.equal(unauth.status, 401)
  assert.match(unauth.headers.get('www-authenticate') ?? '', /resource_metadata="https:\/\/bot\.example\.com\/\.well-known\/oauth-protected-resource"/)

  // 2. Metadata discovery endpoints (both root and /mcp suffix).
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    const r = await fetch(`${base}${path}`)
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('cache-control'), 'no-store')
    const meta = await r.json()
    assert.equal(meta.resource, 'https://bot.example.com/mcp')
    assert.deepEqual(meta.authorization_servers, ['https://bot.example.com'])
  }
  const asMeta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()
  assert.equal(asMeta.authorization_endpoint, 'https://bot.example.com/oauth/authorize')
  assert.equal(asMeta.token_endpoint, 'https://bot.example.com/oauth/token')
  assert.equal(asMeta.registration_endpoint, 'https://bot.example.com/oauth/register')
  assert.deepEqual(asMeta.code_challenge_methods_supported, ['S256'])

  // 3. Dynamic Client Registration (RFC 7591).
  const redirectUri = 'http://127.0.0.1:45678/cb'
  const client = await registerClient(base, redirectUri, 'Claude Code')
  const pkce = makePkcePair()

  // 4. GET /oauth/authorize shows passcode field and CSRF cookie.
  const authGet = await openAuthorize(base, { clientId: client.client_id, redirectUri, challenge: pkce.challenge })
  assert.equal(authGet.res.status, 200)
  assert.match(authGet.html, /name="passcode"/)
  assert.ok(authGet.cookie.startsWith('dko_csrf='))
  assert.ok(authGet.csrf)

  // 5. CSRF mismatch rejected with 403.
  const badCsrf = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: authGet.cookie },
    body: new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: redirectUri,
      state: 'xyz-state',
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      csrf_token: 'bad',
      applicant_name: 'Alice',
      passcode: 'PASS99',
    }),
  })
  assert.equal(badCsrf.status, 403)

  // 6. Unregistered redirect_uri rejected with 400 (never redirects).
  const badRedirect = await openAuthorize(base, { clientId: client.client_id, redirectUri: 'https://evil.example.com/steal', challenge: pkce.challenge })
  assert.equal(badRedirect.res.status, 400)

  // 7. Submit valid request (with dynamic loopback port allowed by RFC 8252).
  const dynamicRedirect = 'http://127.0.0.1:51234/cb'
  const submitRes = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: authGet.cookie },
    body: new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: dynamicRedirect,
      state: 'xyz-state',
      resource: 'https://bot.example.com/mcp',
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      csrf_token: authGet.csrf,
      applicant_name: 'Alice',
      note: 'Client team',
      passcode: 'PASS99',
    }),
  })
  assert.equal(submitRes.status, 200)
  const waitHtml = await submitRes.text()
  const pollBody = extractPollBody(waitHtml)

  // 8. Wrong poll secret rejected with 401.
  const badPoll = await fetch(`${base}/oauth/status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ request_id: pollBody.request_id, poll_secret: 'wrong' }),
  })
  assert.equal(badPoll.status, 401)

  // 9. While pending, poll returns pending.
  const pendingPoll = await (await fetch(`${base}/oauth/status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(pollBody),
  })).json()
  assert.equal(pendingPoll.status, 'pending')

  // 10. Admin sees pending request, cannot grant Main or non-external Bot, then approves front Bot.
  const listed = await admin.accessRequestsList()
  assert.equal(listed.requests.length, 1)
  assert.equal(listed.requests[0].applicantName, 'Alice')
  assert.equal('pollSecretHash' in listed.requests[0], false)

  await assert.rejects(() => admin.accessRequestApprove({ requestId: pollBody.request_id, botIds: ['main'] }), /externalAccess/)
  await assert.rejects(() => admin.accessRequestApprove({ requestId: pollBody.request_id, botIds: ['hidden'] }), /externalAccess/)
  const approved = await admin.accessRequestApprove({ requestId: pollBody.request_id, botIds: ['front'] })
  assert.equal(approved.ok, true)
  assert.equal(approved.user.id, 'alice')

  // 11. Browser poll receives redirect_url with single-use code + state; second poll says already_issued.
  const approvedPoll = await (await fetch(`${base}/oauth/status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(pollBody),
  })).json()
  assert.equal(approvedPoll.status, 'approved')
  const cbUrl = new URL(approvedPoll.redirect_url)
  assert.equal(cbUrl.origin, 'http://127.0.0.1:51234')
  assert.equal(cbUrl.searchParams.get('state'), 'xyz-state')
  const code = cbUrl.searchParams.get('code')
  assert.ok(code && code.startsWith('dko_code_'))

  const secondPoll = await (await fetch(`${base}/oauth/status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(pollBody),
  })).json()
  assert.equal(secondPoll.status, 'already_issued')

  // 12. Wrong PKCE code_verifier rejected with invalid_grant.
  const badVerifier = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: client.client_id,
      redirect_uri: dynamicRedirect,
      code_verifier: makePkcePair().verifier,
    }),
  })
  assert.equal(badVerifier.status, 400)
  assert.equal((await badVerifier.json()).error, 'invalid_grant')

  // 13. Valid PKCE exchange returns real Bearer token.
  const tokenRes = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: client.client_id,
      redirect_uri: dynamicRedirect,
      code_verifier: pkce.verifier,
    }),
  })
  assert.equal(tokenRes.status, 200)
  assert.equal(tokenRes.headers.get('cache-control'), 'no-store')
  const tokenPayload = await tokenRes.json()
  assert.ok(tokenPayload.access_token.startsWith('dke_live_'))
  assert.equal(tokenPayload.token_type, 'Bearer')

  // 14. Issued token works on /mcp initialize (with instructions) and list_bots (only front Bot).
  const mcpInit = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${tokenPayload.access_token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
  })).json()
  assert.match(mcpInit.result.instructions, /list_bots/)

  const mcpList = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${tokenPayload.access_token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_bots', arguments: {} } }),
  })).json()
  assert.deepEqual(mcpList.result.structuredContent.bots, [
    { id: 'front', name: '对外入口', role: 'Front Door' },
  ])

  // 15. Replaying the authorization code fails AND revokes the previously issued token!
  const replayRes = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: client.client_id,
      redirect_uri: dynamicRedirect,
      code_verifier: pkce.verifier,
    }),
  })
  assert.equal(replayRes.status, 400)
  assert.equal((await replayRes.json()).error, 'invalid_grant')

  const afterReplay = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${tokenPayload.access_token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
  })
  assert.equal(afterReplay.status, 401)
})

test('optional passcode disabled omits input; wrong passcode locks out IP; denial, expiry, queue cap, and IP rate limit work', async (t) => {
  // Part A: passcode disabled -> form omits passcode input, approval still required, deny works.
  const noCode = await startGateway(t, {
    accessPasscode: null,
    oauthOptions: { maxPendingRequests: 2, requestLimitPerHour: 2, requestTtlMs: 60_000 },
  })
  const redirectUri = 'http://127.0.0.1:41111/cb'
  const c1 = await registerClient(noCode.base, redirectUri, 'Codex')
  const p1 = makePkcePair()
  const g1 = await openAuthorize(noCode.base, { clientId: c1.client_id, redirectUri, challenge: p1.challenge })
  assert.equal(g1.html.includes('name="passcode"'), false)

  const submit1 = await fetch(`${noCode.base}/oauth/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '203.0.113.1', cookie: g1.cookie },
    body: new URLSearchParams({
      response_type: 'code',
      client_id: c1.client_id,
      redirect_uri: redirectUri,
      code_challenge: p1.challenge,
      code_challenge_method: 'S256',
      csrf_token: g1.csrf,
      applicant_name: 'Bob',
    }),
  })
  assert.equal(submit1.status, 200)
  const poll1 = extractPollBody(await submit1.text())
  await noCode.admin.accessRequestDeny({ requestId: poll1.request_id, reason: 'not invited' })
  const deniedStatus = await (await fetch(`${noCode.base}/oauth/status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(poll1),
  })).json()
  assert.deepEqual(deniedStatus, { status: 'denied', reason: 'not invited' })

  // Part B: queue cap & expiry.
  const submit2 = await fetch(`${noCode.base}/oauth/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '203.0.113.2', cookie: g1.cookie },
    body: new URLSearchParams({ response_type: 'code', client_id: c1.client_id, redirect_uri: redirectUri, code_challenge: p1.challenge, code_challenge_method: 'S256', csrf_token: g1.csrf, applicant_name: 'U2' }),
  })
  assert.equal(submit2.status, 200)
  const poll2 = extractPollBody(await submit2.text())
  const submit3 = await fetch(`${noCode.base}/oauth/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '203.0.113.3', cookie: g1.cookie },
    body: new URLSearchParams({ response_type: 'code', client_id: c1.client_id, redirect_uri: redirectUri, code_challenge: p1.challenge, code_challenge_method: 'S256', csrf_token: g1.csrf, applicant_name: 'U3' }),
  })
  assert.equal(submit3.status, 200)
  // Queue cap = 2 -> 3rd pending request gets 429.
  const submit4 = await fetch(`${noCode.base}/oauth/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '203.0.113.4', cookie: g1.cookie },
    body: new URLSearchParams({ response_type: 'code', client_id: c1.client_id, redirect_uri: redirectUri, code_challenge: p1.challenge, code_challenge_method: 'S256', csrf_token: g1.csrf, applicant_name: 'U4' }),
  })
  assert.equal(submit4.status, 429)

  // Advance clock past TTL -> poll2 reports expired and slot frees up.
  noCode.advance(61_000)
  const expPoll = await (await fetch(`${noCode.base}/oauth/status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(poll2),
  })).json()
  assert.equal(expPoll.status, 'expired')

  // Part C: passcode brute-force lockout isolates per IP.
  await noCode.admin.configUpdate({ accessPasscode: 'GOOD88' })
  const withCode = await startGateway(t, {
    accessPasscode: 'GOOD88',
    oauthOptions: { passcodeFailureLimit: 2, passcodeLockoutMs: 120_000 },
  })
  const c2 = await registerClient(withCode.base, redirectUri, 'Cursor')
  const g2 = await openAuthorize(withCode.base, { clientId: c2.client_id, redirectUri, challenge: p1.challenge })
  const sendTry = (ip, passcode) => fetch(`${withCode.base}/oauth/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': ip, cookie: g2.cookie },
    body: new URLSearchParams({
      response_type: 'code',
      client_id: c2.client_id,
      redirect_uri: redirectUri,
      code_challenge: p1.challenge,
      code_challenge_method: 'S256',
      csrf_token: g2.csrf,
      applicant_name: 'Tester',
      passcode,
    }),
  })
  assert.equal((await sendTry('198.51.100.1', 'BAD1')).status, 403)
  assert.equal((await sendTry('198.51.100.1', 'BAD2')).status, 403)
  assert.equal((await sendTry('198.51.100.1', 'GOOD88')).status, 429)
  // Another IP is unaffected.
  assert.equal((await sendTry('198.51.100.2', 'GOOD88')).status, 200)
})
