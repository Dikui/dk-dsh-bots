// Issue 05 (external client closure verification):
// An independent MCP HTTP client (raw node:http, no session cookie, no DSH login)
// exercises the full public-entry contract over loopback HTTP:
//   - OAuth approval onboarding and direct admin-issued token onboarding
//   - list_bots / send_message / read_messages / get_run / cancel_run / answer_input / resumption
//   - cross-customer isolation (no shared read, no cross-cancel, no unauthorized Bot / Main Bot)
//   - revocation (grant, token, user disable), gateway stop/restart and rate limiting, with recovery
// Everything here is local fake-backend verification. Real production deployment and
// real third-party MCP clients (Claude Code / Codex / Cursor / DSH) are a documented gap.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createEdgeGatewayServer } from '../src/server.js'

function makePkce() {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url')
  return { verifier, challenge }
}

// One fake backend instance shared by both gateway generations in the test, so the
// restart keeps grant/run/thread data visible (as the real host would).
function createSharedFakeBackend() {
  const adminControllers = new Set()
  const listeners = new Set()
  let lease = Object.freeze({ access: 'locked', epoch: 1, serial: 1 })
  const bots = [
    { id: 'main', name: 'Chief', role: 'Lead', isMain: true, externalAccess: false },
    { id: 'b1', name: 'Researcher', role: 'Research', isMain: false, externalAccess: true },
    { id: 'b2', name: 'HiddenBot', role: 'Private', isMain: false, externalAccess: false },
    { id: 'b3', name: 'Front Door', role: 'Front', isMain: false, externalAccess: true },
  ]
  const threads = new Map()
  const messagesByThread = new Map()
  const sent = []
  const cancels = []
  const answers = []
  const snapshots = new Map()

  const backend = {
    apiVersion: 2,
    ensureLoaded: async () => {},
    acquireWriteLease: async () => lease,
    getWriteLease: () => lease,
    assertWriteLease: (given) => {
      if (!lease || lease.access !== 'locked' || !given || given.access !== 'locked' || given.epoch !== lease.epoch || given.serial !== lease.serial) {
        throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
      }
    },
    onWriteLeaseChanged: (cb) => { listeners.add(cb); return () => listeners.delete(cb) },
    getHostState: () => ({ writable: lease?.access === 'locked', access: lease?.access, epoch: lease?.epoch, serial: lease?.serial }),
    listBots: async () => bots,
    getBot: async id => bots.find(b => b.id === id) ?? null,
    ensureExternalThread: async ({ threadId, botId, callerId, threadKey }) => {
      const existing = threads.get(threadId)
      if (existing) return existing
      const created = { threadId, botId, callerId, threadKey, sessionId: `ses_${threadId}`, sessionEpoch: 1 }
      threads.set(threadId, created)
      messagesByThread.set(threadId, [])
      return created
    },
    listExternalThreads: async () => [...threads.values()],
    archiveExternalThread: async (id) => { threads.delete(id) },
    sendExternalMessage: async (req) => {
      sent.push(req)
      const snap = {
        runId: req.runId,
        rootWorkId: req.rootWorkId,
        status: 'running',
        stateVersion: 1,
        rootSessionId: `ses_${req.threadId}`,
        rootSessionEpoch: 1,
      }
      snapshots.set(req.runId, snap)
      return snap
    },
    answerExternalQuestion: async (req) => {
      answers.push(req)
      const cur = snapshots.get(req.runId)
      const next = {
        runId: req.runId,
        rootWorkId: req.rootWorkId,
        status: 'running',
        stateVersion: (cur?.stateVersion ?? 1) + 1,
      }
      snapshots.set(req.runId, next)
      return { ok: true, replayed: false, snapshot: next }
    },
    cancelExternalRun: async (req) => {
      cancels.push(req)
      const cur = snapshots.get(req.runId)
      const next = {
        runId: req.runId,
        rootWorkId: req.rootWorkId,
        status: 'stopping',
        stateVersion: (cur?.stateVersion ?? 1) + 1,
      }
      snapshots.set(req.runId, next)
      return { ok: true, snapshot: next }
    },
    getExternalRunSnapshots: async (runIds) => ({
      snapshots: runIds.map(id => snapshots.get(id)).filter(Boolean),
      missingRunIds: [],
      invalidatedRunIds: [],
    }),
    listExternalRunsUpdatedSince: async () => [...snapshots.values()],
    listMessagesAfter: async (botId, { threadId, cursor }) => ({
      botId,
      sessionId: `ses_${threadId}`,
      sessionChanged: false,
      items: messagesByThread.get(threadId) ?? [],
      cursor: cursor ? 'c2' : 'c1',
      hasMore: false,
    }),
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
    registerEdgeAdmin: (controller) => {
      adminControllers.add(controller)
      return () => { adminControllers.delete(controller) }
    },
  }

  return {
    backend,
    // Latest registered controller; gateways disagree only by test sequencing, so pick the most recent.
    getAdmin: () => { const all = [...adminControllers]; return all.length ? all[all.length - 1] : null },
    sent,
    cancels,
    answers,
    snapshots,
    messagesByThread,
    emit: (ev) => { for (const fn of listeners) fn(ev) },
  }
}

async function startGateway(t, fake, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dke-05-mcp-'))
  const dbPath = opts.dbPath ?? join(dir, 'gateway.sqlite')
  const configPath = join(dir, 'config.json')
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
    authOptions: { now: () => clock },
    oauthOptions: { now: () => clock, ...(opts.oauthOptions ?? {}) },
  })
  const port = await gw.start(fake.backend.getWriteLease())
  const base = `http://127.0.0.1:${port}`
  t.after(async () => {
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { gw, base, port, dbPath, dir, admin: fake.getAdmin(), advance: (ms) => { clock += ms } }
}

// Independent HTTP client: a raw node:http request path (no fetch/cookie jar reuse),
// emulating a third-party MCP client that only knows the public entry URL and a Bearer token.
function rawHttp(base, method, path, { headers = {}, body } = {}) {
  const u = new URL(path, base)
  const payload = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: u.hostname,
      port: Number(u.port),
      path: `${u.pathname}${u.search}`,
      method,
      headers: {
        ...(payload !== undefined ? { 'content-length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode, headers: res.headers, text, json: text ? safeJson(text) : null })
      })
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

function safeJson(text) {
  try { return JSON.parse(text) } catch { return null }
}

// A minimal MCP client bound to one entry URL and at most one credential per call.
function mcpClient(base) {
  let seq = 0
  const post = (token, payload, extraHeaders = {}) => rawHttp(base, 'POST', '/mcp', {
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
    },
    body: payload,
  })
  return {
    post,
    initialize: (token) => post(token, { jsonrpc: '2.0', id: ++seq, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'independent-client', version: '1.0' } } }),
    listTools: (token) => post(token, { jsonrpc: '2.0', id: ++seq, method: 'tools/list' }),
    call: (token, name, args = {}) => post(token, { jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name, arguments: args } }),
    notified: (token) => post(token, { jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-protocol-version': '2025-11-25' }),
  }
}

function extractHidden(html, name) {
  const m = new RegExp(`name="${name}"\\s+value="([^"]*)"`).exec(html)
  return m ? m[1] : ''
}

function extractPollBody(html) {
  const m = /const body = (\{[^;]+\});/.exec(html)
  assert.ok(m, 'waiting page must embed poll body')
  return JSON.parse(m[1])
}

async function registerOAuthClient(base, redirectUri, clientName) {
  const res = await rawHttp(base, 'POST', '/oauth/register', {
    headers: { 'content-type': 'application/json' },
    body: { client_name: clientName, redirect_uris: [redirectUri] },
  })
  assert.equal(res.status, 201)
  return res.json
}

// Complete an OAuth approval onboarding for one applicant and return { token, userId, tokenRecord }.
async function oauthOnboard(base, admin, { applicantName, redirectUri, passcode, botIds, clientName = 'Independent MCP Client' }) {
  const client = await registerOAuthClient(base, redirectUri, clientName)
  const pkce = makePkce()
  const state = `state-${randomBytes(6).toString('hex')}`
  const authUrl = `/oauth/authorize?${new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: pkce.challenge,
    code_challenge_method: 'S256',
    state,
    resource: 'https://bot.example.com/mcp',
  })}`
  const getRes = await rawHttp(base, 'GET', authUrl)
  assert.equal(getRes.status, 200)
  const cookie = String(getRes.headers['set-cookie'] ?? '').split(';')[0]
  const csrf = extractHidden(getRes.text, 'csrf_token')
  const submitRes = await rawHttp(base, 'POST', '/oauth/authorize', {
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: redirectUri,
      state,
      resource: 'https://bot.example.com/mcp',
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      csrf_token: csrf,
      applicant_name: applicantName,
      ...(passcode ? { passcode } : {}),
    }).toString(),
  })
  assert.equal(submitRes.status, 200)
  const pollBody = extractPollBody(submitRes.text)
  const approved = await admin.accessRequestApprove({ requestId: pollBody.request_id, botIds })
  const pollRes = await rawHttp(base, 'POST', '/oauth/status', { headers: { 'content-type': 'application/json' }, body: pollBody })
  assert.equal(pollRes.status, 200)
  assert.equal(pollRes.json.status, 'approved')
  const redirect = new URL(pollRes.json.redirect_url)
  assert.equal(redirect.searchParams.get('state'), state)
  const code = redirect.searchParams.get('code')
  const tokenRes = await rawHttp(base, 'POST', '/oauth/token', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_verifier: pkce.verifier,
    }).toString(),
  })
  assert.equal(tokenRes.status, 200)
  assert.equal(tokenRes.json.token_type, 'Bearer')
  return { token: tokenRes.json.access_token, userId: approved.user.id, applicantName }
}

function assertBots(response, expected) {
  assert.equal(response.status, 200)
  assert.notEqual(response.json.result.isError, true)
  assert.deepEqual(response.json.result.structuredContent.bots.map(bot => bot.id).sort(), expected)
}

test('05: independent HTTP clients onboard via OAuth and token, list/send/read/probe/resume, stay isolated, and recover after revoke/disable/restart', async (t) => {
  const fake = createSharedFakeBackend()
  const gw1 = await startGateway(t, fake, {
    accessPasscode: 'PASS99',
    oauthOptions: { requestLimitPerHour: 20, registerLimitPerHour: 50 },
  })
  const { base } = gw1
  const admin = gw1.admin
  assert.ok(admin)
  await admin.configUpdate({ publicBaseUrl: 'https://bot.example.com' })
  await admin.userSave({ id: 'carol', name: 'Carol', rateLimitPerMin: 1000, dailyQuota: 500, maxConcurrentRuns: 10 })
  const carolTok = await admin.tokenCreate({ userId: 'carol', label: 'cli' })
  await admin.grantSet({ userId: 'carol', botId: 'b1', granted: true })
  await admin.grantSet({ userId: 'carol', botId: 'b3', granted: true })

  // --- Token onboarding: an external client with only the entry URL + Bearer token ---
  const carol = mcpClient(base)
  const initC = await carol.initialize(carolTok.token)
  assert.equal(initC.status, 200)
  assert.equal(initC.json.result.protocolVersion, '2025-11-25')
  const initList = await carol.listTools(carolTok.token)
  assert.equal(initList.json.result.tools.length, 9)
  const carolBots = await carol.call(carolTok.token, 'list_bots')
  assert.deepEqual(
    carolBots.json.result.structuredContent.bots.map(b => b.id).sort(),
    ['b1', 'b3'],
  )

  // --- OAuth approval onboarding for a second customer (Alice) via passcode ---
  const alice = await oauthOnboard(base, admin, {
    applicantName: 'Alice',
    redirectUri: 'http://127.0.0.1:45678/cb',
    passcode: 'PASS99',
    botIds: ['b1'],
  })
  assert.equal(alice.userId, 'alice')
  assert.ok(alice.token.startsWith('dke_live_'))
  assert.equal('access_token' in alice, false)
  // Issued token is persisted as a per-user token record, revocable by admin.
  const aliceTokens = await admin.tokensList({ userId: 'alice' })
  assert.equal(aliceTokens.tokens.length, 1)
  assert.equal('token' in aliceTokens.tokens[0], false)
  const aliceClient = mcpClient(base)
  const aliceBots = await aliceClient.call(alice.token, 'list_bots')
  assert.deepEqual(aliceBots.json.result.structuredContent.bots, [{ id: 'b1', name: 'Researcher', role: 'Research' }])

  // --- Two customers, same entry: both write to b1/t1 ---
  const aliceSend = await aliceClient.call(alice.token, 'send_message', {
    bot: 'b1', text: 'alice secret question', thread_key: 't1', wait_ms: 0, idempotency_key: 'alice-send-1',
  })
  assert.equal(aliceSend.status, 200)
  const aliceRun = aliceSend.json.result.structuredContent
  assert.equal(aliceRun.status, 'running')
  // Carol reading b1/t1 returns her own (empty) view, never Alice's thread_id.
  const carolReadAliceThread = await carol.call(carolTok.token, 'read_messages', { bot: 'b1', thread_key: 't1' })
  assert.equal(carolReadAliceThread.json.result.isError, undefined)
  assert.equal(carolReadAliceThread.json.result.structuredContent.thread_id, null)
  assert.deepEqual(carolReadAliceThread.json.result.structuredContent.items, [])
  const carolSend = await carol.call(carolTok.token, 'send_message', {
    bot: 'b1', text: 'carol parallel task', thread_key: 't1', wait_ms: 0, idempotency_key: 'carol-send-1',
  })
  const carolRun = carolSend.json.result.structuredContent
  assert.equal(carolRun.status, 'running')
  // Each customer got a distinct isolated external thread even though both used b1.
  assert.notEqual(aliceRun.thread_id, carolRun.thread_id)
  assert.equal(fake.sent.length, 2)
  assert.equal(fake.sent[0].callerId, 'alice')
  assert.equal(fake.sent[1].callerId, 'carol')

  // Carol cannot read Alice's run, answer Alice's question, or cancel Alice's run.
  const carolReadAliceRun = await carol.call(carolTok.token, 'get_run', { run_id: aliceRun.run_id })
  assert.equal(carolReadAliceRun.status, 200)
  assert.equal(carolReadAliceRun.json.result.isError, true)
  assert.equal(carolReadAliceRun.json.result.structuredContent.code, 404)
  const carolCancelAlice = await carol.call(carolTok.token, 'cancel_run', { run_id: aliceRun.run_id })
  assert.equal(carolCancelAlice.json.result.isError, true)
  assert.equal(carolCancelAlice.json.result.structuredContent.code, 404)
  assert.equal(fake.cancels.length, 0)
  // Alice cannot read Carol's run either.
  const aliceReadCarol = await aliceClient.call(alice.token, 'get_run', { run_id: carolRun.run_id })
  assert.equal(aliceReadCarol.json.result.isError, true)
  assert.equal(aliceReadCarol.json.result.structuredContent.code, 404)

  // Alice cannot use unauthorized Bot b3 or Main Bot (neither in list_bots nor callable).
  const aliceB3 = await aliceClient.call(alice.token, 'send_message', { bot: 'b3', text: 'nope', wait_ms: 0 })
  assert.equal(aliceB3.json.result.isError, true)
  assert.equal(aliceB3.json.result.structuredContent.code, 404)
  const aliceMain = await aliceClient.call(alice.token, 'send_message', { bot: 'main', text: 'nope', wait_ms: 0 })
  assert.equal(aliceMain.json.result.isError, true)
  assert.equal(aliceMain.json.result.structuredContent.code, 404)
  const aliceHidden = await aliceClient.call(alice.token, 'read_messages', { bot: 'b2', thread_key: 't1' })
  assert.equal(aliceHidden.json.result.isError, true)
  assert.equal(aliceHidden.json.result.structuredContent.code, 404)
  assert.equal(fake.sent.length, 2)

  // Alice gets a reply, reads the thread with a cursor, then resumes with a follow-up turn.
  fake.messagesByThread.set(aliceRun.thread_id, [{ seq: 1, kind: 'bot', text: 'alice answer' }])
  fake.emit({ runId: aliceRun.run_id, rootWorkId: aliceRun.root_work_id, status: 'completed', stateVersion: 3, reply: 'alice final', cursor: 'c1' })
  const aliceGet = await aliceClient.call(alice.token, 'get_run', { run_id: aliceRun.run_id })
  assert.equal(aliceGet.json.result.structuredContent.status, 'completed')
  assert.equal(aliceGet.json.result.structuredContent.reply, 'alice final')
  const aliceMsgs = await aliceClient.call(alice.token, 'read_messages', { bot: 'b1', thread_key: 't1', limit: 10 })
  assert.equal(aliceMsgs.json.result.structuredContent.thread_id, aliceRun.thread_id)
  assert.equal(aliceMsgs.json.result.structuredContent.items[0].text, 'alice answer')
  assert.equal(aliceMsgs.json.result.structuredContent.cursor, 'c1')
  const aliceResume = await aliceClient.call(alice.token, 'send_message', {
    bot: 'b1', text: 'follow up', thread_key: 't1', wait_ms: 0,
  })
  assert.equal(aliceResume.json.result.structuredContent.thread_id, aliceRun.thread_id)
  assert.notEqual(aliceResume.json.result.structuredContent.run_id, aliceRun.run_id)
  fake.emit({ runId: aliceResume.json.result.structuredContent.run_id, rootWorkId: aliceResume.json.result.structuredContent.root_work_id, status: 'completed', stateVersion: 2, reply: 'resumed reply' })
  const aliceResumedGet = await aliceClient.call(alice.token, 'get_run', { run_id: aliceResume.json.result.structuredContent.run_id })
  assert.equal(aliceResumedGet.json.result.structuredContent.reply, 'resumed reply')

  // A shared Bot and thread key must still yield two independent histories.
  fake.emit({ runId: carolRun.run_id, rootWorkId: carolRun.root_work_id, status: 'completed', stateVersion: 2 })
  fake.messagesByThread.set(carolRun.thread_id, [{ seq: 1, kind: 'bot', text: 'carol answer' }])
  const follow = await carol.call(carolTok.token, 'send_message', { bot: 'b1', thread_key: 't1', text: 'follow up', wait_ms: 0 })
  assert.equal(follow.json.result.structuredContent.thread_id, carolRun.thread_id)
  assert.notEqual(follow.json.result.structuredContent.run_id, carolRun.run_id)
  for (const [client, token, run, expected] of [
    [aliceClient, alice.token, aliceRun, 'alice answer'],
    [carol, carolTok.token, carolRun, 'carol answer'],
  ]) {
    const history = await client.call(token, 'read_messages', { bot: 'b1', thread_key: 't1' })
    assert.equal(history.json.result.structuredContent.thread_id, run.thread_id)
    assert.deepEqual(history.json.result.structuredContent.items.map(item => item.text), [expected])
  }

  // A live token and grant cannot override an Owner closing the entry Bot.
  const entry = await fake.backend.getBot('b1')
  entry.externalAccess = false
  const closed = await aliceClient.call(alice.token, 'send_message', { bot: 'b1', text: 'closed', wait_ms: 0 })
  assert.equal(closed.json.result.structuredContent.code, 404)
  const hidden = await aliceClient.call(alice.token, 'list_bots')
  assert.deepEqual(hidden.json.result.structuredContent.bots, [])
  entry.externalAccess = true

  // Revoke the grant for b1 while keeping b3, then restore it.
  await admin.grantSet({ userId: 'carol', botId: 'b1', granted: false })
  const carolAfterGrantRevoke = await carol.call(carolTok.token, 'list_bots')
  assert.deepEqual(carolAfterGrantRevoke.json.result.structuredContent.bots.map(b => b.id), ['b3'])
  const carolB1Denied = await carol.call(carolTok.token, 'send_message', { bot: 'b1', text: 'blocked', wait_ms: 0 })
  assert.equal(carolB1Denied.json.result.isError, true)
  assert.equal(carolB1Denied.json.result.structuredContent.code, 404)
  await admin.grantSet({ userId: 'carol', botId: 'b1', granted: true })
  const carolRestored = await carol.call(carolTok.token, 'list_bots')
  assert.deepEqual(carolRestored.json.result.structuredContent.bots.map(b => b.id).sort(), ['b1', 'b3'])

  // (b) Revoke Alice's OAuth-issued token: immediate 401 with resource_metadata; old token stays dead, new token works.
  await admin.tokenRevoke({ tokenId: aliceTokens.tokens[0].id })
  const aliceRevoked = await aliceClient.call(alice.token, 'list_bots')
  assert.equal(aliceRevoked.status, 401)
  assert.match(aliceRevoked.headers['www-authenticate'] ?? '', /resource_metadata="https:\/\/bot\.example\.com\/\.well-known\/oauth-protected-resource"/)
  const aliceNewTok = await admin.tokenCreate({ userId: 'alice', label: 'after-revoke' })
  const aliceNewBots = await aliceClient.call(aliceNewTok.token, 'list_bots')
  assertBots(aliceNewBots, ['b1'])

  // (c) Disable Carol: authenticate returns 401 edge/user-disabled; re-enable restores access.
  await admin.userToggle({ id: 'carol', enabled: false })
  const carolDisabled = await carol.call(carolTok.token, 'list_bots')
  assert.equal(carolDisabled.status, 401)
  assert.equal(carolDisabled.json.error, 'edge/user-disabled')
  await admin.userToggle({ id: 'carol', enabled: true })
  const carolEnabled = await carol.call(carolTok.token, 'list_bots')
  assertBots(carolEnabled, ['b1', 'b3'])

  // (d) Auth-failure lockout: repeated failed auth (disabled user / revoked token) from one IP
  // locks that IP (edge/auth-locked 429 + Retry-After) and another customer arriving from a
  // different proxy-reported IP is unaffected; after the lockout window the IP recovers.
  // Advance the clock to clear the short 60s failure window of the disabled-user probes
  // above, then hit the locked IP with enough bad tokens to reach the 10-failure limit.
  gw1.advance(2 * 60_000)
  let locked = null
  for (let i = 0; i < 15; i += 1) {
    const probe = await carol.call('dke_live_deadbeefdeadbeef', 'list_bots')
    if (probe.status === 429) { locked = probe; break }
    assert.equal(probe.status, 401)
  }
  assert.ok(locked, 'expected per-IP auth lockout after repeated failures')
  assert.equal(locked.json.error, 'edge/auth-locked')
  assert.ok(Number(locked.headers['retry-after']) >= 1)
  // Even a valid Carol token is refused from the locked IP.
  const carolLocked = await carol.call(carolTok.token, 'list_bots')
  assert.equal(carolLocked.status, 429)
  assert.equal(carolLocked.json.error, 'edge/auth-locked')
  // Another customer arriving from a different proxy-reported IP is unaffected.
  const carolOtherIp = await mcpClient(base).post(
    carolTok.token,
    { jsonrpc: '2.0', id: 9001, method: 'tools/call', params: { name: 'list_bots', arguments: {} } },
    { 'x-forwarded-for': '203.0.113.77' },
  )
  assertBots(carolOtherIp, ['b1', 'b3'])
  // Recovery: once the lockout window passes, the same client works again.
  gw1.advance(5 * 60_000 + 1_000)
  const carolAfterLockout = await carol.call(carolTok.token, 'list_bots')
  assertBots(carolAfterLockout, ['b1', 'b3'])

  // (e) Per-user /mcp rate limit: rateLimitPerMin=2 on Carol -> 3rd /mcp request in 60s is
  // 429 edge/rate-limited with Retry-After; the bucket is per user (any token), and it
  // recovers on the next clock window.
  await admin.userSave({ id: 'carol', name: 'Carol', rateLimitPerMin: 2, dailyQuota: 500, maxConcurrentRuns: 10 })
  gw1.advance(61_000)
  const rlClient = mcpClient(base)
  assertBots(await rlClient.call(carolTok.token, 'list_bots'), ['b1', 'b3'])
  assertBots(await rlClient.call(carolTok.token, 'list_bots'), ['b1', 'b3'])
  const rlThird = await rlClient.call(carolTok.token, 'list_bots')
  assert.equal(rlThird.status, 429)
  assert.equal(rlThird.json.error, 'edge/rate-limited')
  assert.ok(Number(rlThird.headers['retry-after']) >= 1)
  // Alice (different user) is unaffected by Carol's rate limit.
  assertBots(await aliceClient.call(aliceNewTok.token, 'list_bots'), ['b1'])
  // Next 60s window: Carol recovers.
  gw1.advance(61_000)
  assertBots(await rlClient.call(carolTok.token, 'list_bots'), ['b1', 'b3'])
  await admin.userSave({ id: 'carol', name: 'Carol', rateLimitPerMin: 1000, dailyQuota: 500, maxConcurrentRuns: 10 })

  // --- Stop gateway (simulate entry closure) then restart on same DB: clients rejected while stopped, work resumes ---
  const port = gw1.port
  // Closing the gateway must reject the listening port, then a new generation on the same
  // DB/backend serves the same clients again (the admin controller rotates, so re-fetch it).
  await gw1.gw.close()
  const closedClient = mcpClient(`http://127.0.0.1:${port}`)
  let closeRefused = null
  try {
    await closedClient.call(carolTok.token, 'list_bots')
  } catch (err) {
    closeRefused = err
  }
  assert.ok(closeRefused, 'closed gateway must reject HTTP clients')
  assert.match(String(closeRefused.code ?? closeRefused.message), /ECONNREFUSED/)
  const gw2 = await startGateway(t, fake, { dbPath: gw1.dbPath, dir: gw1.dir })
  // The helper's admin registry is shared: after gw2 starts, fake.getAdmin() returns gw2's controller.
  const admin2 = fake.getAdmin()
  assert.ok(admin2)
  const carolAfterRestart = mcpClient(gw2.base)
  const afterRestart = await carolAfterRestart.call(carolTok.token, 'list_bots')
  assert.equal(afterRestart.status, 200)
  assert.deepEqual(afterRestart.json.result.structuredContent.bots.map(b => b.id).sort(), ['b1', 'b3'])
  // Alice's old revoked token remains revoked after restart; her new token still reads her own thread history.
  const aliceRevokedAfterRestart = await mcpClient(gw2.base).call(alice.token, 'list_bots')
  assert.equal(aliceRevokedAfterRestart.status, 401)
  const aliceAfterRestart = await mcpClient(gw2.base).call(aliceNewTok.token, 'read_messages', { bot: 'b1', thread_key: 't1' })
  assert.equal(aliceAfterRestart.json.result.structuredContent.thread_id, aliceRun.thread_id)
  assert.equal(aliceAfterRestart.json.result.structuredContent.items[0].text, 'alice answer')

  // --- needs_input answer via answer_input by owner; non-owner, already settled ---
  const aliceNeeds = await mcpClient(gw2.base).call(aliceNewTok.token, 'send_message', { bot: 'b1', text: 'need confirm', thread_key: 'need', wait_ms: 0 })
  const needsRun = aliceNeeds.json.result.structuredContent
  fake.emit({
    runId: needsRun.run_id,
    rootWorkId: needsRun.root_work_id,
    status: 'needs_input',
    stateVersion: 2,
    needsInput: { waitId: 'wait_1', version: 0, question: 'Confirm?' },
  })
  const carolAfterRestart2 = mcpClient(gw2.base)
  const nonOwnerAns = await carolAfterRestart2.call(carolTok.token, 'answer_input', {
    run_id: needsRun.run_id, wait_id: 'wait_1', version: 0, answer: 'yes',
  })
  assert.equal(nonOwnerAns.json.result.isError, true)
  assert.equal(nonOwnerAns.json.result.structuredContent.code, 404)
  assert.equal(fake.answers.length, 0)
  const ownerAns = await mcpClient(gw2.base).call(aliceNewTok.token, 'answer_input', {
    run_id: needsRun.run_id, wait_id: 'wait_1', version: 0, answer: 'yes', idempotency_key: 'ans-1',
  })
  assert.equal(ownerAns.json.result.isError, undefined)
  assert.equal(ownerAns.json.result.structuredContent.ok, true)
  assert.equal(fake.answers.length, 1)
  assert.equal(fake.answers[0].callerId, 'alice')

  // --- Admin-initiated lifecycle: cancel own run via admin control (not customer); customer cancels own run ---
  const cancelNeeds = await mcpClient(gw2.base).call(aliceNewTok.token, 'cancel_run', { run_id: needsRun.run_id })
  assert.equal(cancelNeeds.json.result.isError, undefined)
  assert.equal(cancelNeeds.json.result.structuredContent.status, 'stopping')
  assert.equal(fake.cancels.length, 1)
  // Host settles the cancellation to a terminal `stopped` state; a second cancel must not call the host again.
  fake.emit({ runId: needsRun.run_id, rootWorkId: needsRun.root_work_id, status: 'stopped', stateVersion: 4 })
  const cancelTerminal = await mcpClient(gw2.base).call(aliceNewTok.token, 'cancel_run', { run_id: needsRun.run_id })
  assert.equal(cancelTerminal.json.result.structuredContent.status, 'stopped')
  assert.equal(fake.cancels.length, 1, 'terminal run must not be re-cancelled')

  // Health stays unauthenticated after restart.
  const health = await rawHttp(gw2.base, 'GET', '/v1/health')
  assert.deepEqual(health.json, { ok: true, writable: true })

  // --- Post-restart lifecycle through the admin controller: revoke a grant, verify denial,
  // re-approve through the OAuth queue path for a fresh customer, and verify only granted Bots ---
  // passcode: null -> approval works when the team access passcode is unset (optional path).
  const dave = await oauthOnboard(gw2.base, admin2, {
    applicantName: 'Dave',
    redirectUri: 'http://127.0.0.1:45679/cb',
    passcode: null,
    botIds: ['b3'],
    clientName: 'Independent MCP Client 2',
  })
  assert.equal(dave.userId, 'dave')
  const daveClient = mcpClient(gw2.base)
  const daveBots = await daveClient.call(dave.token, 'list_bots')
  assert.deepEqual(daveBots.json.result.structuredContent.bots, [{ id: 'b3', name: 'Front Door', role: 'Front' }])
  // Dave cannot see or call Carol's/Alice's Bot b1.
  const daveB1 = await daveClient.call(dave.token, 'send_message', { bot: 'b1', text: 'no', wait_ms: 0 })
  assert.equal(daveB1.json.result.isError, true)
  assert.equal(daveB1.json.result.structuredContent.code, 404)
  // Dave cannot read Alice's thread.
  const daveReadAlice = await daveClient.call(dave.token, 'read_messages', { bot: 'b1', thread_key: 't1' })
  assert.equal(daveReadAlice.json.result.isError, true)
  assert.equal(daveReadAlice.json.result.structuredContent.code, 404)
})
