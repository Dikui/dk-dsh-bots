import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { generateToken } from '../src/auth.js'
import { createEdgeGatewayServer } from '../src/server.js'
import { addonApiVersion, apply as applyEdgeGateway } from '../index.js'

function createFakeBackendV2() {
  const listeners = new Set()
  const leaseListeners = new Set()
  let lease = Object.freeze({ access: 'locked', epoch: 1, serial: 1 })
  let ensureLoadedCalls = 0
  let acquireCalls = 0
  let adminController = null
  let adminRegisterCount = 0
  let adminUnregisterCount = 0
  const threads = new Map()
  const sent = []
  const answers = []
  const cancels = []
  const snapshots = new Map()
  const missingInvalidated = new Set()
  const bots = [
    { id: 'main', name: 'Chief', role: 'Lead', isMain: true, externalAccess: false },
    { id: 'b1', name: 'Researcher', role: 'Research', isMain: false, externalAccess: true },
    { id: 'b2', name: 'HiddenBot', role: 'Private', isMain: false, externalAccess: false },
  ]
  const messagesByThread = new Map()

  const backend = {
    apiVersion: 2,
    ensureLoaded: async () => { ensureLoadedCalls += 1 },
    acquireWriteLease: async () => { acquireCalls += 1; return lease },
    getWriteLease: () => lease,
    assertWriteLease: (given) => {
      if (!lease || lease.access !== 'locked' || !given || given.access !== 'locked' || given.epoch !== lease.epoch || given.serial !== lease.serial) {
        throw Object.assign(new Error('lease lost'), { code: 'ELOCKLOST' })
      }
    },
    onWriteLeaseChanged: (cb) => {
      leaseListeners.add(cb)
      return () => leaseListeners.delete(cb)
    },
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
    archiveExternalThread: async id => threads.delete(id),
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
      missingRunIds: runIds.filter(id => missingInvalidated.has(id)),
      invalidatedRunIds: runIds.filter(id => missingInvalidated.has(id)),
    }),
    listExternalRunsUpdatedSince: async () => [...snapshots.values()],
    listMessagesAfter: async (botId, { threadId, cursor }) => ({
      botId,
      sessionId: `ses_${threadId}`,
      sessionChanged: false,
      items: messagesByThread.get(threadId) ?? [{ seq: 1, kind: 'bot', text: 'hello' }],
      cursor: cursor ? 'c2' : 'c1',
      hasMore: false,
    }),
    subscribe: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    registerEdgeAdmin: (controller) => {
      adminRegisterCount += 1
      adminController = controller
      return () => {
        adminUnregisterCount += 1
        if (adminController === controller) adminController = null
      }
    },
  }

  return {
    backend,
    bots,
    sent,
    answers,
    cancels,
    snapshots,
    missingInvalidated,
    messagesByThread,
    emit: (ev) => { for (const fn of listeners) fn(ev) },
    setLease: (nextLease, notify = true) => {
      lease = nextLease
      if (notify) for (const fn of leaseListeners) fn(nextLease)
    },
    listenerCount: () => listeners.size,
    getAdmin: () => adminController,
    stats: () => ({ ensureLoadedCalls, acquireCalls, adminRegisterCount, adminUnregisterCount }),
  }
}

async function rpc(base, token, payload, headers = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(payload),
  })
  const text = await res.text()
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: text ? JSON.parse(text) : null,
  }
}

test('constructor opens no DB or subscription; apply requires locked lease and rebuilds cleanly on (epoch, serial) change', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-lease-'))
  const dbPath = join(dir, 'gateway.sqlite')
  const configPath = join(dir, 'config.json')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  assert.equal(addonApiVersion, 2)
  const fake = createFakeBackendV2()

  // Constructor MUST NOT open SQLite DB or subscribe to events.
  const gw = createEdgeGatewayServer({ dbPath, configPath, backend: fake.backend, host: '127.0.0.1', port: 0 })
  assert.equal(existsSync(dbPath), false)
  assert.equal(fake.listenerCount(), 0)
  assert.equal(fake.getAdmin(), null)

  // Refuses unlocked lease.
  await assert.rejects(() => gw.start(Object.freeze({ access: 'unlocked', epoch: 1, serial: 0 })), /locked/)
  assert.equal(existsSync(dbPath), false)
  assert.equal(fake.listenerCount(), 0)
  await gw.close()

  // apply() rejects missing/v1 apiVersion strictly.
  assert.throws(() => applyEdgeGateway(
    { dkBots: { ...fake.backend, apiVersion: undefined }, get: () => ({ ...fake.backend, apiVersion: undefined }), logger: {} },
    { enabled: true, dbPath, configPath, host: '127.0.0.1', port: 0 },
  ), /apiVersion 2/)

  // apply() awaits ensureLoaded + acquireWriteLease before opening DB/listening/registering.
  const handle = applyEdgeGateway(
    { dkBots: fake.backend, get: k => (k === 'dkBots' ? fake.backend : undefined), logger: {} },
    { enabled: true, dbPath, configPath, host: '127.0.0.1', port: 0 },
  )
  await handle.ready
  t.after(() => handle.dispose())
  assert.equal(fake.stats().ensureLoadedCalls >= 1, true)
  assert.equal(fake.stats().acquireCalls >= 1, true)
  assert.equal(handle.gateway.listening, true)
  assert.equal(fake.listenerCount(), 2)
  assert.ok(fake.getAdmin())
  const gen1 = handle.gateway.generation
  const port1 = handle.gateway.port

  // Rapid lease loss + reacquire with SAME boolean writable=true but NEW (epoch, serial)!
  fake.setLease(Object.freeze({ access: 'locked', epoch: 2, serial: 1 }), true)
  await new Promise(r => setTimeout(r, 80))
  assert.equal(handle.gateway.listening, true)
  assert.ok(handle.gateway.generation > gen1)
  assert.equal(handle.gateway.leaseKey, 'locked:2:1')
  assert.equal(fake.stats().adminUnregisterCount >= 1, true)
  assert.equal(fake.stats().adminRegisterCount >= 2, true)
  assert.equal(fake.listenerCount(), 2)
  assert.ok(port1 > 0)

  // Losing lease to unlocked stops listening and unregisters admin controller.
  fake.setLease(Object.freeze({ access: 'unlocked', epoch: 2, serial: 0 }), true)
  await new Promise(r => setTimeout(r, 80))
  assert.equal(handle.gateway.listening, false)
  assert.equal(fake.getAdmin(), null)
  assert.equal(fake.listenerCount(), 0)
})

test('strict 2-endpoint allowlist, MCP 2025-11-25 contract, 6 tools, 409 business errors, answer_input quota separation, crash recovery, and B3 revocation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dke-mcp-http-'))
  const dbPath = join(dir, 'gateway.sqlite')
  const configPath = join(dir, 'config.json')
  const fake = createFakeBackendV2()
  const gw = createEdgeGatewayServer({
    dbPath,
    configPath,
    backend: fake.backend,
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: 'https://bot.example.com',
  })
  const port = await gw.start(fake.backend.getWriteLease())
  const base = `http://127.0.0.1:${port}`
  t.after(async () => {
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // 1. Health endpoint (unauth).
  const health = await fetch(`${base}/v1/health`)
  assert.equal(health.status, 200)
  assert.equal(health.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await health.json(), { ok: true, writable: true })
  assert.equal((await fetch(`${base}/v1/health`, { method: 'POST' })).status, 405)

  // 2. Method allowlist on /mcp and strict 404s on ALL deprecated routes.
  const getMcp = await fetch(`${base}/mcp`)
  assert.equal(getMcp.status, 405)
  assert.equal(getMcp.headers.get('allow'), 'POST')
  assert.equal((await fetch(`${base}/mcp`, { method: 'DELETE' })).status, 405)

  for (const deprecated of [
    '/', '/index.html', '/manifest.webmanifest', '/styles.css', '/app.js',
    '/v1/ui-kit', '/v1/auth/config', '/v1/auth/feishu/callback',
    '/v1/sync', '/v1/bots/b1/turns', '/v1/bots/b1/messages', '/v1/bots/b1/new-part',
    '/v1/bots/b1/settings', '/v1/bots/b1/capabilities', '/v1/bots/b1/memory',
    '/v1/bots/b1/schedules', '/v1/runs/r1', '/v1/runs/r1/cancel',
    '/v1/push/target', '/v1/chat/completions', '/sse',
  ]) {
    const r = await fetch(`${base}${deprecated}`)
    assert.equal(r.status, 404, `expected 404 for deprecated path ${deprecated}`)
  }

  // Provision Alice via edge-admin controller.
  const admin = fake.getAdmin()
  assert.ok(admin)
  assert.equal((await admin.status()).available, true)
  await admin.configUpdate({ publicBaseUrl: 'https://mcp.example.com' })
  await assert.rejects(() => admin.configUpdate({ publicBaseUrl: 'http://insecure.example.com' }), /HTTPS/)
  await admin.userSave({ id: 'alice', name: 'Alice', rateLimitPerMin: 100, dailyQuota: 10, maxConcurrentRuns: 2 })
  const tokObj = await admin.tokenCreate({ userId: 'alice', label: 'cli' })
  assert.ok(tokObj.token.startsWith('dke_live_'))
  const listedToks = await admin.tokensList({ userId: 'alice' })
  assert.equal('token' in listedToks.tokens[0], false)

  // grantSet rejects Main Bot and externalAccess:false Bot!
  await assert.rejects(() => admin.grantSet({ userId: 'alice', botId: 'main', granted: true }), /externalAccess/)
  await assert.rejects(() => admin.grantSet({ userId: 'alice', botId: 'b2', granted: true }), /externalAccess/)
  await admin.grantSet({ userId: 'alice', botId: 'b1', granted: true })

  // 3. Auth, WWW-Authenticate, Origin, Protocol-Version, batch, and 202 semantics.
  const unauthRes = await rpc(base, null, { jsonrpc: '2.0', id: 1, method: 'ping' }, { cookie: 'dke_session=abc' })
  assert.equal(unauthRes.status, 401)
  assert.match(unauthRes.headers.get('www-authenticate') ?? '', /resource_metadata="https:\/\/mcp\.example\.com\/\.well-known\/oauth-protected-resource"/)
  assert.equal((await fetch(`${base}/mcp?token=${tokObj.token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 400)
  assert.equal((await rpc(base, tokObj.token, { jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'https://evil.example.com' })).status, 403)
  assert.equal((await rpc(base, tokObj.token, { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'mcp-protocol-version': '1999-01-01' })).status, 400)
  // Missing MCP-Protocol-Version falls back compatibly.
  const pingOk = await rpc(base, tokObj.token, { jsonrpc: '2.0', id: 1, method: 'ping' })
  assert.equal(pingOk.status, 200)
  assert.equal(pingOk.headers.get('cache-control'), 'no-store')
  assert.deepEqual(pingOk.json.result, {})
  // Batch array rejected.
  assert.equal((await rpc(base, tokObj.token, [{ jsonrpc: '2.0', id: 1, method: 'ping' }])).status, 400)
  // Notification returns empty 202.
  const notif = await rpc(base, tokObj.token, { jsonrpc: '2.0', method: 'notifications/initialized' })
  assert.equal(notif.status, 202)
  assert.equal(notif.text, '')
  assert.equal(notif.headers.get('cache-control'), 'no-store')
  // SSE-only Accept rejected with 406 (dual Accept with application/json passes above).
  assert.equal((await rpc(base, tokObj.token, { jsonrpc: '2.0', id: 99, method: 'ping' }, { accept: 'text/event-stream' })).status, 406)

  // 4. initialize + tools/list (exact 9 tools).
  const initRes = await rpc(base, tokObj.token, {
    jsonrpc: '2.0',
    id: 2,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
  })
  assert.equal(initRes.status, 200)
  assert.equal(initRes.json.result.protocolVersion, '2025-11-25')
  assert.ok(initRes.json.result.capabilities.tools)
  assert.match(initRes.json.result.instructions, /list_bots/)
  assert.match(initRes.json.result.instructions, /prepare_upload/)
  assert.match(initRes.json.result.instructions, /list_files/)
  assert.match(initRes.json.result.instructions, /get_file/)
  assert.match(initRes.json.result.instructions, /thread_key/)
  assert.match(initRes.json.result.instructions, /get_run/)
  assert.match(initRes.json.result.instructions, /needs_input/)
  assert.match(initRes.json.result.instructions, /waiting_approval/)

  const listTools = await rpc(base, tokObj.token, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, { 'mcp-protocol-version': '2025-11-25' })
  assert.deepEqual(
    listTools.json.result.tools.map(tool => tool.name),
    ['list_bots', 'send_message', 'prepare_upload', 'list_files', 'get_file', 'answer_input', 'get_run', 'read_messages', 'cancel_run'],
  )

  // 5. list_bots only exposes granted external non-Main bots.
  const listBots = await rpc(base, tokObj.token, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_bots', arguments: {} } })
  assert.deepEqual(listBots.json.result.structuredContent.bots, [{ id: 'b1', name: 'Researcher', role: 'Research' }])
  const shareMenu = async () => (await rpc(base, tokObj.token, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_bots', arguments: { view: 'share' } } })).json.result.structuredContent.share_actions
  assert.deepEqual(await shareMenu(), { b1: [] })
  fake.bots[1].shareOptions = [{ label: '处理', id: 'direct-a' }, { label: '核对', id: 'review-a' }]
  assert.deepEqual(await shareMenu(), { b1: ['处理', '核对'] })

  // 6. send_message -> needs_input short-wait, subActor separation, and 409 thread-busy business error.
  const send1 = await rpc(base, tokObj.token, {
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'send_message',
      arguments: { bot: 'b1', text: 'hi', share_action: 'review-a', thread_key: 't1', wait_ms: 50, idempotency_key: 'idem_1' },
    },
  })
  assert.equal(send1.status, 200)
  assert.equal(fake.sent[0].shareAction, 'review-a')
  delete fake.bots[1].shareOptions
  const run1 = send1.json.result.structuredContent
  assert.equal(run1.status, 'running')
  assert.equal(run1.root_work_id, `w_ext_${run1.run_id}`)

  // Sub-actor event MUST NOT overwrite root sessionId/sessionEpoch!
  fake.emit({
    runId: run1.run_id,
    rootWorkId: run1.root_work_id,
    status: 'delegating',
    stateVersion: 2,
    subActor: { botId: 'sub_1', sessionId: 'ses_sub_should_not_leak', sessionEpoch: 99 },
  })
  const afterSub = gw.store.getRun(run1.run_id)
  assert.equal(afterSub.status, 'delegating')
  assert.equal(afterSub.sessionId, `ses_${run1.thread_id}`)
  assert.equal(afterSub.sessionEpoch, 1)

  // Idempotency payload mismatch -> MCP isError: true with code 409 (HTTP 200).
  const idemConflict = await rpc(base, tokObj.token, {
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: {
      name: 'send_message',
      arguments: { bot: 'b1', text: 'hi', thread_key: 't1', wait_ms: 0, idempotency_key: 'idem_1' },
    },
  })
  assert.equal(idemConflict.status, 200)
  assert.equal(idemConflict.json.result.isError, true)
  assert.equal(idemConflict.json.result.structuredContent.code, 409)
  assert.equal(idemConflict.json.result.structuredContent.error, 'edge/idempotency-conflict')

  // Concurrent active run on same thread -> MCP isError: true with code 409.
  const threadBusy = await rpc(base, tokObj.token, {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'send_message', arguments: { bot: 'b1', text: 'parallel on same thread', thread_key: 't1', wait_ms: 0 } },
  })
  assert.equal(threadBusy.status, 200)
  assert.equal(threadBusy.json.result.isError, true)
  assert.equal(threadBusy.json.result.structuredContent.code, 409)
  assert.equal(threadBusy.json.result.structuredContent.error, 'edge/thread-busy')

  // 7. Quota-exhausted user CAN still answer_input! + pending receipt crash recovery.
  gw.store.updateUserQuotas('alice', { dailyQuota: 1, maxConcurrentRuns: 1 })
  fake.emit({
    runId: run1.run_id,
    rootWorkId: run1.root_work_id,
    status: 'needs_input',
    stateVersion: 4, // intentional gap (2 -> 4)
    needsInput: { waitId: 'wait_1', version: 2, question: 'Confirm?' },
  })
  // Simulate pending crash receipt saved before host answer settled locally.
  gw.store.reserveAnswerIdempotency({
    userId: 'alice',
    scope: 'answer_input',
    idempotencyKey: 'ans_idem_1',
    payloadHash: (await import('../src/runs.js')).answerPayloadHash({
      runId: run1.run_id,
      waitId: 'wait_1',
      version: 2,
      answer: 'yes',
    }),
    resourceId: 'wait_1',
    expiresAt: Date.now() + 60_000,
  })
  const ansRes = await rpc(base, tokObj.token, {
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: {
      name: 'answer_input',
      arguments: { run_id: run1.run_id, wait_id: 'wait_1', version: 2, answer: 'yes', idempotency_key: 'ans_idem_1' },
    },
  })
  assert.equal(ansRes.status, 200)
  assert.equal(ansRes.json.result.isError, undefined)
  assert.equal(ansRes.json.result.structuredContent.ok, true)
  assert.equal(ansRes.json.result.structuredContent.replayed, true)
  assert.equal(fake.answers.length, 1)
  assert.equal(gw.store.getIdempotencyKey('alice', 'answer_input', 'ans_idem_1').status, 'settled')

  // Complete run1 so thread t1 is free again.
  fake.emit({
    runId: run1.run_id,
    rootWorkId: run1.root_work_id,
    status: 'done', // host done -> completed
    stateVersion: 6,
    reply: 'final answer',
    cursor: 'c1',
  })
  const getCompleted = await rpc(base, tokObj.token, {
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: { name: 'get_run', arguments: { run_id: run1.run_id } },
  })
  assert.equal(getCompleted.json.result.structuredContent.status, 'completed')
  assert.equal(getCompleted.json.result.structuredContent.reply, 'final answer')

  // Terminal immutability: stale/same-version or non-terminal events cannot revert completed run or overwrite reply.
  fake.emit({ runId: run1.run_id, rootWorkId: run1.root_work_id, status: 'running', stateVersion: 7, reply: 'reverted' })
  fake.emit({ runId: run1.run_id, rootWorkId: run1.root_work_id, status: 'completed', stateVersion: 6, reply: 'overwritten-same-ver' })
  fake.emit({ runId: run1.run_id, rootWorkId: run1.root_work_id, status: 'failed', reply: 'overwritten-no-ver' })
  const stillCompleted = gw.store.getRun(run1.run_id)
  assert.equal(stillCompleted.status, 'completed')
  assert.equal(stillCompleted.replyText, 'final answer')
  assert.equal(stillCompleted.stateVersion, 6)

  // 8. B3: revoke token DURING send_message short-wait -> refuses to return reply body!
  gw.store.updateUserQuotas('alice', { dailyQuota: 50, maxConcurrentRuns: 5 })
  const revTok = await admin.tokenCreate({ userId: 'alice', label: 'short-wait' })
  const sendPromise = rpc(base, revTok.token, {
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'send_message', arguments: { bot: 'b1', text: 'secret reply', thread_key: 't2', wait_ms: 5000 } },
  })
  await new Promise(r => setTimeout(r, 40))
  await admin.tokenRevoke({ tokenId: revTok.id })
  const latestRun = fake.sent.at(-1)
  fake.emit({ runId: latestRun.runId, rootWorkId: latestRun.rootWorkId, status: 'completed', stateVersion: 2, reply: 'TOP_SECRET_MUST_NOT_RETURN' })
  const revResp = await sendPromise
  assert.equal(revResp.status, 401)
  assert.equal(revResp.text.includes('TOP_SECRET_MUST_NOT_RETURN'), false)
  // Does not cancel the underlying host run!
  assert.equal(fake.cancels.length, 0)

  // 9. connectInfo & threadsList & runCancel via edge-admin controller.
  const conn = await admin.connectInfo({ userId: 'alice', lang: 'zh' })
  assert.equal(conn.mcpUrl, 'https://mcp.example.com/mcp')
  assert.equal(JSON.stringify(conn).includes(tokObj.token), false)
  assert.equal(JSON.stringify(conn).includes('dke_live_'), false)
  assert.match(conn.templates.aiPrompt, /请帮我接入一个远程 Bot 服务/)
  assert.match(conn.templates.aiPrompt, /https:\/\/mcp\.example\.com\/mcp/)
  assert.match(conn.templates.aiSkill, /^---\nname: dk-bots/m)
  const thrList = await admin.threadsList({ userId: 'alice' })
  assert.equal(thrList.threads.length, 2)

  // Start another active run and cancel via admin.runCancel.
  const s3 = await rpc(base, tokObj.token, {
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'send_message', arguments: { bot: 'b1', text: 'cancel me', share_action: 'none', thread_key: 't3', wait_ms: 0 } },
  })
  assert.equal(fake.sent.at(-1).shareAction, 'none')
  const r3 = s3.json.result.structuredContent
  const adminCanceled = await admin.runCancel({ runId: r3.run_id, rootWorkId: r3.root_work_id })
  assert.equal(adminCanceled.status, 'stopping')
  assert.equal(fake.cancels.length, 1)

  // 10. read_messages works for caller-owned thread.
  fake.messagesByThread.set(run1.thread_id, [{ seq: 1, kind: 'bot', text: 'hello' }])
  const msgs = await rpc(base, tokObj.token, {
    jsonrpc: '2.0',
    id: 12,
    method: 'tools/call',
    params: { name: 'read_messages', arguments: { bot: 'b1', thread_key: 't1' } },
  })
  assert.equal(msgs.status, 200)
  assert.equal(msgs.json.result.structuredContent.items[0].text, 'hello')

  // 11. Version gap triggers getExternalRunSnapshots catch-up on get_run; undispatched queued fails only when missing+invalidated.
  const s4 = await rpc(base, tokObj.token, {
    jsonrpc: '2.0',
    id: 13,
    method: 'tools/call',
    params: { name: 'send_message', arguments: { bot: 'b1', text: 'gap test', thread_key: 't4', wait_ms: 0 } },
  })
  const r4 = s4.json.result.structuredContent
  fake.snapshots.set(r4.run_id, { runId: r4.run_id, rootWorkId: r4.root_work_id, status: 'paused_verification', stateVersion: 5, approvalSummary: { reason: 'verify' } })
  const gapRun = await rpc(base, tokObj.token, {
    jsonrpc: '2.0',
    id: 14,
    method: 'tools/call',
    params: { name: 'get_run', arguments: { run_id: r4.run_id } },
  })
  assert.equal(gapRun.json.result.structuredContent.status, 'paused_verification')
  assert.equal(gapRun.json.result.structuredContent.state_version, 5)

  // Verify undispatched queued run converges to failed ONLY when host confirms missing && invalidated.
  const qThr = gw.store.createThread({ threadId: 'thr_q_lost', userId: 'alice', botId: 'b1', threadKey: 'q_lost' })
  gw.store.createRunAtomic({
    userId: 'alice',
    run: { runId: 'run_q_lost', botId: 'b1', botName: 'Researcher', threadId: qThr.threadId, rootWorkId: 'w_ext_run_q_lost', requestId: 'ext:thr_q_lost:w_ext_run_q_lost', status: 'queued' },
  })
  fake.missingInvalidated.add('run_q_lost')
  const lostGet = await rpc(base, tokObj.token, {
    jsonrpc: '2.0',
    id: 15,
    method: 'tools/call',
    params: { name: 'get_run', arguments: { run_id: 'run_q_lost' } },
  })
  assert.equal(lostGet.json.result.structuredContent.status, 'failed')
  assert.equal(lostGet.json.result.structuredContent.error_code, 'edge/undispatched-lost')

  // Gap detection from stateVersion=0 directly to >=2 triggers getExternalRunSnapshots catch-up.
  const g0Thr = gw.store.createThread({ threadId: 'thr_gap0', userId: 'alice', botId: 'b1', threadKey: 'gap0' })
  gw.store.createRunAtomic({
    userId: 'alice',
    run: { runId: 'run_gap0', botId: 'b1', botName: 'Researcher', threadId: g0Thr.threadId, rootWorkId: 'w_ext_run_gap0', requestId: 'ext:thr_gap0:w_ext_run_gap0', status: 'queued', stateVersion: 0 },
  })
  fake.snapshots.set('run_gap0', { runId: 'run_gap0', rootWorkId: 'w_ext_run_gap0', status: 'waiting_approval', stateVersion: 3, approvalSummary: { tool: 'shell' } })
  fake.emit({ runId: 'run_gap0', rootWorkId: 'w_ext_run_gap0', status: 'running', stateVersion: 2 })
  await new Promise(r => setTimeout(r, 30))
  const caughtUp = gw.store.getRun('run_gap0')
  assert.equal(caughtUp.status, 'waiting_approval')
  assert.equal(caughtUp.stateVersion, 3)

  // Verify zero unused generateToken warning.
  assert.ok(generateToken().raw.startsWith('dke_live_'))

  // 12. server/discover pre-negotiation probe (e.g. Claude Code 2026-07-28) returns
  // HTTP 200 JSON-RPC -32601 instead of HTTP 400 so clients fall back cleanly to initialize.
  const discoverProbe = await rpc(base, tokObj.token, {
    jsonrpc: '2.0',
    id: 'server-discover-probe-1',
    method: 'server/discover',
    params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
  }, { 'mcp-protocol-version': '2026-07-28' })
  assert.equal(discoverProbe.status, 200)
  assert.equal(discoverProbe.json?.error?.code, -32601)

  // 13. Codex connect template includes non-interactive codex exec approval hint.
  assert.match(conn.templates.codex, /default_tools_approval_mode\s*=\s*"approve"/)

  // 14. bot.deleted event & threadsList() reconciliation archive orphan threads and revoke orphan grants.
  const ghostThr = gw.store.createThread({ threadId: 'thr_ghost_ev', userId: 'alice', botId: 'b_ghost_ev', threadKey: 'g1' })
  gw.store.grantBot({ userId: 'alice', botId: 'b_ghost_ev' })
  assert.equal(gw.store.hasGrant('alice', 'b_ghost_ev'), true)
  fake.emit({ type: 'bot.deleted', botId: 'b_ghost_ev' })
  assert.equal(gw.store.getThread(ghostThr.threadId).archivedAt != null, true)
  assert.equal(gw.store.hasGrant('alice', 'b_ghost_ev'), false)

  const ghostThr2 = gw.store.createThread({ threadId: 'thr_ghost_rec', userId: 'alice', botId: 'b_ghost_rec', threadKey: 'g2' })
  gw.store.grantBot({ userId: 'alice', botId: 'b_ghost_rec' })
  const reconciledList = await admin.threadsList({ userId: 'alice' })
  assert.equal(reconciledList.threads.some(thr => thr.threadId === ghostThr2.threadId), false)
  assert.equal(gw.store.getThread(ghostThr2.threadId).archivedAt != null, true)
  assert.equal(gw.store.hasGrant('alice', 'b_ghost_rec'), false)

  // 15. External answer_input hitting 409 conflict (e.g. desktop answered first) triggers catch-up snapshot sync.
  const raceThr = gw.store.createThread({ threadId: 'thr_race', userId: 'alice', botId: 'b1', threadKey: 'race' })
  gw.store.createRunAtomic({
    userId: 'alice',
    run: {
      runId: 'run_race',
      botId: 'b1',
      botName: 'Researcher',
      threadId: raceThr.threadId,
      rootWorkId: 'w_ext_run_race',
      requestId: 'ext:thr_race:w_ext_run_race',
      status: 'needs_input',
      stateVersion: 2,
      needsInput: { waitId: 'wt_race', version: 1, question: 'Proceed?' },
    },
  })
  const origAnswerFn = fake.backend.answerExternalQuestion
  fake.backend.answerExternalQuestion = async () => {
    fake.snapshots.set('run_race', {
      runId: 'run_race',
      rootWorkId: 'w_ext_run_race',
      status: 'running',
      stateVersion: 3,
      needsInput: null,
    })
    throw Object.assign(new Error('Question wait is already answered'), { status: 409, code: 'coordination/conflict' })
  }
  const raceRes = await rpc(base, tokObj.token, {
    jsonrpc: '2.0',
    id: 16,
    method: 'tools/call',
    params: {
      name: 'answer_input',
      arguments: { run_id: 'run_race', wait_id: 'wt_race', version: 1, answer: 'late' },
    },
  })
  fake.backend.answerExternalQuestion = origAnswerFn
  assert.equal(raceRes.json.result.isError, true)
  assert.equal(raceRes.json.result.structuredContent.code, 409)
  await new Promise(r => setTimeout(r, 30))
  const syncedRace = gw.store.getRun('run_race')
  assert.equal(syncedRace.status, 'running')
  assert.equal(syncedRace.stateVersion, 3)
  assert.equal(syncedRace.needsInput, null)

  // 16. Admin sendThreadMessage bypasses quotas, unpacks nested snapshot, excludes admin sends from caller dailyQuota, enforces single-flight 409, and forwards answeredBy/attachments.
  const adminThr = gw.store.createThread({ threadId: 'thr_admin_send', userId: 'alice', botId: 'b1', threadKey: 'admin-followup' })
  gw.store.updateUserQuotas('alice', { dailyQuota: 1, maxConcurrentRuns: 1 })
  const countBeforeAdmin = gw.store.countRunsByUserSince('alice', 0)
  const sentBefore = fake.sent.length
  const origSendExternalMessage = fake.backend.sendExternalMessage
  fake.backend.sendExternalMessage = async (req) => {
    const snap = await origSendExternalMessage(req)
    return { ok: true, runId: req.runId, rootWorkId: req.rootWorkId, snapshot: snap }
  }
  const adminSent = await admin.sendThreadMessage({
    threadId: adminThr.threadId,
    text: 'Follow up with screenshot',
    attachments: [{ kind: 'image', name: 'shot.png', mime: 'image/png', data: 'aGVsbG8=' }],
    answeredBy: 'desktop',
  })
  fake.backend.sendExternalMessage = origSendExternalMessage
  assert.equal(adminSent.ok, true)
  assert.equal(adminSent.status, 'running')
  assert.equal(fake.sent.length, sentBefore + 1)
  assert.equal(fake.sent.at(-1).answeredBy, 'desktop')
  assert.equal(fake.sent.at(-1).attachments[0].name, 'shot.png')
  assert.equal(gw.store.getRun(adminSent.runId).status, 'running')

  // Concurrent admin send on the same busy thread fails with 409 edge/thread-busy.
  await assert.rejects(
    () => admin.sendThreadMessage({ threadId: adminThr.threadId, text: 'overlap' }),
    err => err?.status === 409 && err?.code === 'edge/thread-busy',
  )

  // Admin desktop follow-ups do not count against the external caller's dailyQuota.
  assert.equal(gw.store.countRunsByUserSince('alice', 0), countBeforeAdmin)
  gw.store.updateRun(adminSent.runId, { status: 'completed', stateVersion: 2 })
  assert.equal(gw.store.countRunsByUserSince('alice', 0), countBeforeAdmin)
})
