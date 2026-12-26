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

test('member PIN enables single-user multi-client auto-approval across browser OAuth and /oauth/device with lockout & cross-flow guard', async (t) => {
  const { base, admin } = await startGateway(t, {
    accessPasscode: null,
    oauthOptions: { pinFailureLimit: 3, pinLockoutMs: 120_000 },
  })

  // 0. AS metadata advertises device_authorization_endpoint.
  const asMeta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()
  assert.equal(asMeta.device_authorization_endpoint, 'https://bot.example.com/oauth/device')

  // 1. First client (browser OAuth) sets a personal PIN and waits for admin approval once.
  const redirectUri = 'http://127.0.0.1:42222/cb'
  const c1 = await registerClient(base, redirectUri, 'Claude Code')
  const p1 = makePkcePair()
  const g1 = await openAuthorize(base, { clientId: c1.client_id, redirectUri, challenge: p1.challenge, state: 'st1' })
  assert.equal(g1.html.includes('name="member_pin"'), true)

  const submit1 = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '203.0.113.20', cookie: g1.cookie },
    body: new URLSearchParams({
      response_type: 'code',
      client_id: c1.client_id,
      redirect_uri: redirectUri,
      code_challenge: p1.challenge,
      code_challenge_method: 'S256',
      state: 'st1',
      csrf_token: g1.csrf,
      applicant_name: 'Dikui',
      member_pin: '886699',
    }),
  })
  assert.equal(submit1.status, 200)
  const poll1 = extractPollBody(await submit1.text())
  const pendingList = await admin.accessRequestsList()
  assert.equal(pendingList.requests[0].hasPendingPin, true)
  assert.equal('pendingPinHash' in pendingList.requests[0], false)

  const approved1 = await admin.accessRequestApprove({ requestId: poll1.request_id, userId: 'dikui', botIds: ['front'] })
  assert.equal(approved1.user.hasPin, true)
  assert.equal('pinHash' in approved1.user, false)

  // 2. Second browser Agent (Cursor) with matching name + PIN auto-approves via 200 HTML page (compatible with CSP form-action 'self')!
  const c2 = await registerClient(base, redirectUri, 'Cursor')
  const p2 = makePkcePair()
  const g2 = await openAuthorize(base, { clientId: c2.client_id, redirectUri, challenge: p2.challenge, state: 'st2' })
  const autoRes = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '203.0.113.21', cookie: g2.cookie },
    body: new URLSearchParams({
      response_type: 'code',
      client_id: c2.client_id,
      redirect_uri: redirectUri,
      code_challenge: p2.challenge,
      code_challenge_method: 'S256',
      state: 'st2',
      csrf_token: g2.csrf,
      applicant_name: 'Dikui',
      member_pin: '886699',
    }),
  })
  assert.equal(autoRes.status, 200)
  assert.match(autoRes.headers.get('content-security-policy') ?? '', /form-action 'self'/)
  const autoHtml = await autoRes.text()
  const targetMatch = autoHtml.match(/const target = ("(?:\\.|[^"])*");/)
  assert.ok(targetMatch)
  const loc = new URL(JSON.parse(targetMatch[1]))
  assert.equal(loc.searchParams.get('state'), 'st2')
  const autoCode = loc.searchParams.get('code')
  assert.ok(autoCode)
  const tok2Res = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: autoCode,
      client_id: c2.client_id,
      redirect_uri: redirectUri,
      code_verifier: p2.verifier,
    }),
  })
  assert.equal(tok2Res.status, 200)
  const tok2 = await tok2Res.json()
  assert.ok(tok2.access_token.startsWith('dke_live_'))

  // 3. Shortcut /oauth/device with matching name + PIN auto-approves immediately with Bearer token!
  const devAutoRes = await fetch(`${base}/oauth/device`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.22' },
    body: JSON.stringify({ applicant_name: 'dikui', member_pin: '886699', client_name: 'Shortcut (iPhone)' }),
  })
  assert.equal(devAutoRes.status, 200)
  const devAuto = await devAutoRes.json()
  assert.equal(devAuto.status, 'approved')
  assert.equal(devAuto.user_id, 'dikui')
  assert.ok(devAuto.access_token.startsWith('dke_live_'))

  // Auto-issued device token works directly against /mcp!
  const listRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${devAuto.access_token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_bots', arguments: {} } }),
  })
  assert.equal(listRes.status, 200)
  assert.equal((await listRes.json()).result.structuredContent.bots[0].id, 'front')

  // 4. First-time Shortcut device pairing without PIN -> pending -> admin approve -> one-time poll claim; /oauth/status rejects cross-flow!
  const devPendRes = await fetch(`${base}/oauth/device`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.23' },
    body: JSON.stringify({ applicant_name: 'Carol', member_pin: '', client_name: 'Shortcut (iPad)' }),
  })
  assert.equal(devPendRes.status, 200)
  const devPend = await devPendRes.json()
  assert.equal(devPend.status, 'pending')
  assert.ok(devPend.request_id && devPend.poll_secret)

  // Cross-flow guard: browser /oauth/status must refuse device request.
  const crossRes = await fetch(`${base}/oauth/status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(devPend),
  })
  assert.equal(crossRes.status, 400)

  await admin.accessRequestApprove({ requestId: devPend.request_id, botIds: ['front'] })
  const devClaim = await (await fetch(`${base}/oauth/device/poll`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(devPend),
  })).json()
  assert.equal(devClaim.status, 'approved')
  assert.ok(devClaim.access_token.startsWith('dke_live_'))

  // Second poll after claim returns exchanged (no replay).
  const devAgain = await (await fetch(`${base}/oauth/device/poll`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(devPend),
  })).json()
  assert.equal(devAgain.status, 'exchanged')

  // 5. Wrong PIN returns 403 and locks out after 3 tries (429), while blank PIN falls back to admin queue.
  const tryPin = pin => fetch(`${base}/oauth/device`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.24' },
    body: JSON.stringify({ applicant_name: 'Dikui', member_pin: pin, client_name: 'Shortcut (Mac)' }),
  })
  assert.equal((await tryPin('0000')).status, 403)
  assert.equal((await tryPin('0001')).status, 403)
  assert.equal((await tryPin('0002')).status, 403)
  assert.equal((await tryPin('886699')).status, 429)

  // Blank PIN bypasses PIN check and enters pending queue for admin recovery.
  const blankRes = await fetch(`${base}/oauth/device`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.25' },
    body: JSON.stringify({ applicant_name: 'Dikui', client_name: 'Shortcut (Reset)' }),
  })
  assert.equal(blankRes.status, 200)
  assert.equal((await blankRes.json()).status, 'pending')
})

test('default OAuth and device requests have no expiry before or after admin approval', async (t) => {
  const { base, admin, gw, advance } = await startGateway(t, { accessPasscode: null })
  const redirectUri = 'http://127.0.0.1:41234/cb'
  const client = await registerClient(base, redirectUri, 'Async Client')
  const pkce = makePkcePair()

  const g = await openAuthorize(base, { clientId: client.client_id, redirectUri, challenge: pkce.challenge })
  const submit = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '203.0.113.30', cookie: g.cookie },
    body: new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      csrf_token: g.csrf,
      applicant_name: 'AsyncBrowser',
    }),
  })
  assert.equal(submit.status, 200)
  const waitHtml = await submit.text()
  assert.match(waitHtml, /长期有效/)
  assert.doesNotMatch(waitHtml, /分钟内有效/)
  const oauthPoll = extractPollBody(waitHtml)

  const devRes = await fetch(`${base}/oauth/device`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.31' },
    body: JSON.stringify({ applicant_name: 'AsyncDevice', client_name: 'Shortcut Async' }),
  })
  assert.equal(devRes.status, 200)
  const devBody = await devRes.json()
  assert.equal(devBody.status, 'pending')
  assert.equal('expires_in' in devBody, false)

  // Advance 24 hours: both requests stay pending in list and stats.
  advance(24 * 60 * 60_000)
  const listed = await admin.accessRequestsList()
  const byId = new Map(listed.requests.map(r => [r.requestId, r]))
  assert.equal(byId.get(oauthPoll.request_id)?.status, 'pending')
  assert.equal(byId.get(oauthPoll.request_id)?.expiresAt, null)
  assert.equal(byId.get(devBody.request_id)?.status, 'pending')
  assert.equal(byId.get(devBody.request_id)?.expiresAt, null)
  assert.equal(gw.store.stats().pendingAccessRequests, 2)

  // Admin approves both after 24h.
  const apprOAuth = await admin.accessRequestApprove({ requestId: oauthPoll.request_id, botIds: ['front'] })
  assert.equal(apprOAuth.ok, true)
  assert.equal(apprOAuth.request.expiresAt, null)
  const apprDev = await admin.accessRequestApprove({ requestId: devBody.request_id, botIds: ['front'] })
  assert.equal(apprDev.ok, true)
  assert.equal(apprDev.request.expiresAt, null)

  // Advance another 24 hours before clients poll: both still claim cleanly.
  advance(24 * 60 * 60_000)
  const { request_id, poll_secret } = devBody
  const devClaim = await (await fetch(`${base}/oauth/device/poll`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ request_id, poll_secret }),
  })).json()
  assert.equal(devClaim.status, 'approved')
  assert.ok(devClaim.access_token.startsWith('dke_live_'))

  const statusPayload = await (await fetch(`${base}/oauth/status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(oauthPoll),
  })).json()
  assert.equal(statusPayload.status, 'approved')
  const code = new URL(statusPayload.redirect_url).searchParams.get('code')
  assert.ok(code)

  const tokRes = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_verifier: pkce.verifier,
    }),
  })
  assert.equal(tokRes.status, 200)
  const tok = await tokRes.json()
  assert.ok(tok.access_token.startsWith('dke_live_'))
})

test('startup clears legacy positive expires_at on pending OAuth/device requests when requestTtlMs is disabled', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-oauth-legacy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'gateway.sqlite')
  const configPath = join(dir, 'config.json')
  const fake = makeFakeBackend()
  const clock = 1_700_000_100_000

  const gw1 = createEdgeGatewayServer({
    dbPath,
    configPath,
    backend: fake.backend,
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: 'https://bot.example.com',
    oauthOptions: { now: () => clock, requestTtlMs: 60_000 },
  })
  await gw1.start(fake.backend.getWriteLease())
  const req = gw1.store.createOAuthRequest({
    requestId: 'req_legacy_pending',
    flowType: 'device',
    clientName: 'Legacy Shortcut',
    applicantName: 'LegacyUser',
    pollSecretHash: createHash('sha256').update('legacy-secret').digest('hex'),
    nowMs: clock - 120_000,
    expiresAt: clock - 60_000,
  })
  assert.equal(req.expiresAt, clock - 60_000)
  await gw1.close()

  const fake2 = makeFakeBackend()
  const gw2 = createEdgeGatewayServer({
    dbPath,
    configPath,
    backend: fake2.backend,
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: 'https://bot.example.com',
    oauthOptions: { now: () => clock },
  })
  await gw2.start(fake2.backend.getWriteLease())
  t.after(() => gw2.close())

  const listed = await fake2.getAdmin().accessRequestsList()
  const legacy = listed.requests.find(r => r.requestId === 'req_legacy_pending')
  assert.ok(legacy)
  assert.equal(legacy.status, 'pending')
  assert.equal(legacy.expiresAt, null)

  const approved = await fake2.getAdmin().accessRequestApprove({ requestId: 'req_legacy_pending', botIds: ['front'] })
  assert.equal(approved.ok, true)
  assert.equal(approved.request.expiresAt, null)
})
