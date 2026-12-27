import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ConnectionAuthentication, HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

function makeSessionEvents(records) {
  return records.map((event, index) => ({
    event: { seq: index + 1, time: 1_700_000_000_000 + index * 1000, ...event },
  }))
}

function setupRuntime(t, { sessions, initialState, readOnlyReason } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-ext-viewer-'))
  const ctx = fakeContext()
  const pageMap = sessions ?? new Map()
  ctx.sessionController = {
    ...(ctx.sessionController ?? {}),
    events: async ({ address, beforeSeq, throughSeq, maxMessages = 100 }) => {
      const all = pageMap.get(address.sessionId) ?? []
      const upper = throughSeq === undefined ? all : all.filter(r => r.event.seq <= throughSeq)
      const filtered = beforeSeq === undefined ? upper : upper.filter(r => r.event.seq < beforeSeq)
      const start = Math.max(0, filtered.length - maxMessages)
      return {
        records: filtered.slice(start),
        hasMore: start > 0,
      }
    },
  }
  const provided = {}
  const origProvide = ctx.provide?.bind(ctx)
  ctx.provide = (key, svc) => {
    provided[key] = svc
    return origProvide?.(key, svc)
  }
  const origGet = ctx.get?.bind(ctx)
  ctx.get = (key) => {
    if (key in provided) return provided[key]
    if (key === 'agents') {
      return { get: sid => (pageMap.has(sid) ? { session: { id: sid, seq: (pageMap.get(sid)?.length ?? 0) + 1 } } : undefined) }
    }
    return origGet?.(key)
  }

  writeFileSync(join(home, 'state.json'), JSON.stringify(initialState))

  let route
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    if (options.path === '/api/bot') route = options
    return origRegister(options)
  }

  const rt = createRuntime(ctx, { home, memory: false })
  if (readOnlyReason !== undefined) {
    rt.readOnly = () => readOnlyReason
  }
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  // Calls the exact Fetch route as DSH does after trusted Origin + Owner admission.
  const callFetch = async (endpoint, payload) => {
    const req = new Request('http://dsh.internal/api/bot', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload }),
    })
    const res = await route.fetch(req)
    const body = await res.json()
    return { status: res.status, body }
  }

  return { ctx, rt, callFetch, route }
}

function baseState() {
  return {
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', name: 'Chief', sessionId: 'm1', createdAt: 1 },
      b1: { id: 'b1', name: '资产入口', role: '资产导入', sessionId: 'b1', externalAccess: true, createdAt: 2 },
      b2: { id: 'b2', name: '信息专员', role: '调研', sessionId: 'b2', externalAccess: true, createdAt: 3 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    externalSessions: {
      thr_root_1: {
        threadId: 'thr_root_1',
        botId: 'b1',
        callerId: 'alice',
        threadKey: 'import-batch-1',
        role: 'root',
        rootWorkId: 'w_ext_1',
        sessionId: 'ses_ext_1',
        sessionEpoch: 1,
        segments: [],
        createdAt: Date.now() - 3000,
        updatedAt: Date.now() - 500,
      },
      thr_archived: {
        threadId: 'thr_archived',
        botId: 'b1',
        callerId: 'alice',
        threadKey: 'old-import',
        role: 'root',
        rootWorkId: null,
        sessionId: 'ses_ext_arch',
        sessionEpoch: 1,
        segments: [],
        createdAt: Date.now() - 5000,
        updatedAt: Date.now() - 4000,
        archivedAt: Date.now() - 1000,
      },
      thr_sub_1: {
        threadId: 'thr_sub_1',
        botId: 'b1',
        callerId: 'alice',
        threadKey: 'sub:internal',
        role: 'sub',
        rootWorkId: 'w_ext_1',
        sessionId: 'ses_ext_sub',
        sessionEpoch: 1,
        segments: [],
        createdAt: Date.now() - 2000,
        updatedAt: Date.now() - 400,
      },
      thr_other_bot: {
        threadId: 'thr_other_bot',
        botId: 'b2',
        callerId: 'bob',
        threadKey: 'weekly-brief',
        role: 'root',
        rootWorkId: null,
        sessionId: 'ses_ext_2',
        sessionEpoch: 1,
        segments: [],
        createdAt: Date.now() - 1000,
        updatedAt: Date.now() - 200,
      },
    },
  }
}

test('DSH admits only live Owners to the exact Bot route; Web access does not confer desktop proof', async t => {
  const { rt, route } = setupRuntime(t, {
    initialState: baseState(), sessions: new Map([['ses_ext_1', []]]),
  })
  await rt.load()
  const root = new Context()
  t.after(() => root.fiber.dispose())
  const auth = new ConnectionAuthentication(root)
  const connection = new HostConnectionService(root, ['web.test'])
  const owner = connection.createPeer({ principal: { kind: 'owner' } })
  // Substitute only the login provider. DSH owns source checks, Peer lifetime,
  // exact-route selection and the principal check before the plugin callback.
  auth.register({ authenticate: req => req.headers.get('cookie') === 'session=valid' ? owner : undefined })
  connection.fetch.register(route)
  const api = connection.createSharedFetchHandler('/api')
  const request = (endpoint, payload, headers) => new Request('http://dsh.internal/api/bot', {
    method: 'POST', headers: { host: 'web.test', origin: 'https://web.test', cookie: 'session=valid', ...headers },
    body: JSON.stringify({ endpoint, payload, owner: true, localDesktop: true }),
  })
  const call = async (endpoint, payload, headers) => {
    const req = request(endpoint, payload, headers)
    const admission = connection.admit(req)
    if ('rejection' in admission) return new Response(null, { status: admission.rejection })
    return api.fetch(req, admission.peer)
  }
  const list = 'external-threads-list'
  for (const endpoint of [list, 'external-thread-messages', 'edge-admin-status', 'create-bot', 'update-bot']) {
    const payload = { id: 'b1', externalAccess: true, localDesktop: true }
    assert.equal((await call(endpoint, payload, { cookie: '', authorization: 'Bearer customer' })).status, 401)
    assert.equal((await api.fetch(request(endpoint, payload), { principal: { kind: 'guest' } })).status, 403)
  }
  for (const headers of [{ host: 'other.test' }, { origin: 'https://other.test' }, { 'sec-fetch-site': 'cross-site' }]) {
    assert.equal((await call(list, {}, headers)).status, 403)
  }
  const result = await (await call(list, { botId: 'b1' }, { 'x-forwarded-for': '192.0.2.1' })).json()
  assert.deepEqual(result.value.threads.map(x => x.threadId), ['thr_root_1'])
  assert.equal((await (await call('external-thread-messages', { threadId: 'thr_root_1' })).json()).ok, true)
  for (const endpoint of ['workerCommand', 'workerSnapshot']) assert.equal((await call(endpoint, {})).status, 403)
  await owner.dispose()
  assert.equal((await call(list, {})).status, 401)
})

test('channelCall rejects owner routes even with localDesktop: true', async (t) => {
  const { rt } = setupRuntime(t, { initialState: baseState() })
  await rt.load()
  const localDesktop = { requestOrigin: 'http://dsh.internal', localDesktop: true }
  for (const endpoint of ['external-threads-list', 'external-thread-messages']) {
    const payload = endpoint === 'external-thread-messages' ? { threadId: 'thr_root_1' } : {}
    for (const meta of [undefined, false, {}, true, { remote: true, localDesktop: true },
      { localDesktop: true }, { requestOrigin: 'http://dsh.internal', localDesktop: true }]) {
      const res = await rt.channelCall(endpoint, payload, undefined, meta)
      assert.equal(res.ok, false, `${endpoint} meta=${JSON.stringify(meta)}`)
      assert.equal(res.error?.code, 'bot/refused')
    }
  }
  for (const endpoint of ['edge-admin-threads-list', 'update-bot', 'create-bot']) {
    for (const meta of [undefined, {}, localDesktop]) {
      const res = await rt.channelCall(endpoint, { externalAccess: true }, undefined, meta)
      assert.equal(res.ok, false, endpoint)
      assert.equal(res.error?.code, 'bot/refused')
    }
  }
  // Worker stays local-desktop guarded.
  const workerDenied = await rt.channelCall('workerCommand', {}, undefined, {})
  assert.equal(workerDenied.ok, false)
  assert.equal(workerDenied.error?.code, 'bot/refused')
  // Ordinary local-desktop channel calls keep working.
  const state = await rt.channelCall('state', {}, undefined, localDesktop)
  assert.equal(state.ok, true)
})

test('external-threads-list filters by botId, excludes sub sessions, respects includeArchived, and works without edgeAdminController', async (t) => {
  const { rt, callFetch } = setupRuntime(t, { initialState: baseState(), readOnlyReason: 'another host owns team' })
  await rt.load()
  rt.edgeAdminController = undefined

  const allRes = await callFetch('external-threads-list', {})
  assert.equal(allRes.status, 200)
  assert.equal(allRes.body.ok, true)
  assert.deepEqual(allRes.body.value.threads.map(x => x.threadId), ['thr_other_bot', 'thr_root_1'])
  assert.equal(allRes.body.value.threads[1].botName, '资产入口')
  assert.equal(allRes.body.value.threads[1].callerId, 'alice')

  const b1Only = await callFetch('external-threads-list', { botId: 'b1' })
  assert.deepEqual(b1Only.body.value.threads.map(x => x.threadId), ['thr_root_1'])

  const withArchived = await callFetch('external-threads-list', { botId: 'b1', includeArchived: true })
  assert.deepEqual(withArchived.body.value.threads.map(x => x.threadId), ['thr_root_1', 'thr_archived'])
})

test('external-threads-list and live projection expose compact preview from session or inbox fallback', async (t) => {
  const initial = baseState()
  initial.externalSessions.thr_other_bot.preview = '  Weekly   summary\nfor product sync  '
  const { rt, callFetch } = setupRuntime(t, { initialState: initial })
  await rt.load()
  rt.edgeAdminController = undefined

  rt.coordDb.openExternalRootWork({
    runId: 'run_preview_1',
    rootWorkId: 'w_ext_1',
    botId: 'b1',
    threadId: 'thr_root_1',
    logicalAddress: 'ext:thr_root_1',
    sessionId: 'ses_ext_1',
    callerId: 'alice',
    requestId: 'req_preview_1',
    text: 'Import batch 12 assets from iOS export',
  })

  const listRes = await callFetch('external-threads-list', {})
  assert.equal(listRes.status, 200)
  const byId = Object.fromEntries(listRes.body.value.threads.map(x => [x.threadId, x]))
  assert.equal(byId.thr_other_bot.preview, 'Weekly summary for product sync')
  assert.equal(byId.thr_root_1.preview, 'Import batch 12 assets from iOS export')

  const stateRes = await callFetch('state', {})
  assert.equal(stateRes.status, 200)
  const liveById = Object.fromEntries((stateRes.body.value.externalThreads ?? []).map(x => [x.threadId, x]))
  assert.equal(liveById.thr_other_bot?.preview, 'Weekly summary for product sync')
  assert.equal(liveById.thr_root_1?.preview, 'Import batch 12 assets from iOS export')
})

test('external-thread-messages reads caller/bot/question items, paginates cleanly, enforces validation, and isolates main-chat cache', async (t) => {
  const sessions = new Map([
    ['b1', makeSessionEvents([
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Main desktop message' }] } },
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'Main desktop reply' }] } } },
    ])],
    ['ses_ext_1', makeSessionEvents([
      { type: 'user/message', data: { source: { kind: 'bot', role: 'request', coordWorkId: 'w_ext_1' }, content: [{ type: 'text', text: '请导入资产 A' }] } },
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '先核对以下信息' }] } } },
      { type: 'tool/call', data: { callId: 'call_q1', name: 'ask_user', arguments: { question: '目标库是哪个？', detail: '请选择分类', options: [{ label: '研发', description: '工程资产' }, { label: '设计' }] } } },
      { type: 'user/message', data: { source: { kind: 'bot', role: 'answer', coordWorkId: 'w_ext_1' }, content: [{ type: 'text', text: '研发库' }] } },
      { type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: '已提交资产 A 导入' }] } } },
    ])],
  ])
  const { ctx, rt, callFetch } = setupRuntime(t, { sessions, initialState: baseState() })
  await rt.load()

  // Seed main-chat preview/lastSeq caches before reading external thread.
  const dkBots = ctx.get('dkBots')
  const mainBefore = await dkBots.listMessagesAfter('b1', { limit: 10 })
  assert.equal(mainBefore.items.at(-1)?.text, 'Main desktop reply')
  const botsBefore = await dkBots.listBots()
  const b1Before = botsBefore.find(b => b.id === 'b1')

  // Initial page (latest 2 messages).
  const initial = await callFetch('external-thread-messages', { botId: 'b1', threadId: 'thr_root_1', limit: 2 })
  assert.equal(initial.status, 200)
  assert.equal(initial.body.ok, true)
  assert.deepEqual(initial.body.value.items.map(i => [i.kind, i.text]), [
    ['user', '研发库'],
    ['bot', '已提交资产 A 导入'],
  ])
  assert.equal(initial.body.value.hasOlder, true)
  assert.ok(initial.body.value.olderCursor)
  assert.ok(initial.body.value.cursor)

  // Backward pagination (`before`).
  const older = await callFetch('external-thread-messages', {
    botId: 'b1',
    threadId: 'thr_root_1',
    before: initial.body.value.olderCursor,
    limit: 5,
  })
  assert.equal(older.body.ok, true)
  assert.deepEqual(older.body.value.items.map(i => [i.kind, i.text]), [
    ['user', '请导入资产 A'],
    ['bot', '先核对以下信息'],
    ['question', '目标库是哪个？'],
  ])
  const qItem = older.body.value.items[2]
  assert.equal(qItem.detail, '请选择分类')
  assert.deepEqual(qItem.options, [
    { label: '研发', description: '工程资产' },
    { label: '设计' },
  ])
  assert.equal(older.body.value.hasOlder, false)

  // Forward incremental catch-up (`cursor`).
  sessions.get('ses_ext_1').push(
    { event: { seq: 6, time: 1_700_000_010_000, type: 'assistant/message', data: { turn: 3, message: { content: [{ type: 'text', text: '导入回执：rec_123' }] } } } },
  )
  const forward = await callFetch('external-thread-messages', {
    botId: 'b1',
    threadId: 'thr_root_1',
    cursor: initial.body.value.cursor,
    limit: 10,
  })
  assert.equal(forward.body.ok, true)
  assert.deepEqual(forward.body.value.items.map(i => [i.kind, i.text]), [
    ['bot', '导入回执：rec_123'],
  ])

  // Confirm main-chat preview & lastSeq cache were NOT clobbered by reading external thread.
  const botsAfter = await dkBots.listBots()
  const b1After = botsAfter.find(b => b.id === 'b1')
  assert.equal(b1After.preview, b1Before.preview)
  assert.equal(b1After.lastSeq, b1Before.lastSeq)

  // Opt-in includeTools exposes non-ask_user tool/call entries with status and patch.name summary without duplicating ask_user.
  sessions.get('ses_ext_1').push(
    { event: { seq: 7, time: 1_700_000_011_000, type: 'tool/call', data: { callId: 'call_t1', name: 'asset_plan', arguments: { op: 'create', library: 'insights', patch: { name: 'Asset B' } } } } },
    { event: { seq: 8, time: 1_700_000_012_000, type: 'tool/result', data: { callId: 'call_t1', isError: false } } },
    { event: { seq: 9, time: 1_700_000_013_000, type: 'tool/call', data: { callId: 'call_t2', name: 'bash', arguments: { command: 'echo hi' } } } },
  )
  const withoutTools = await callFetch('external-thread-messages', { botId: 'b1', threadId: 'thr_root_1', limit: 20 })
  assert.equal(withoutTools.body.ok, true)
  assert.equal(withoutTools.body.value.items.some(i => i.kind === 'tool'), false)

  const withTools = await callFetch('external-thread-messages', { botId: 'b1', threadId: 'thr_root_1', limit: 20, includeTools: true })
  assert.equal(withTools.body.ok, true)
  const toolItems = withTools.body.value.items.filter(i => i.kind === 'tool')
  assert.deepEqual(toolItems.map(i => [i.toolName, i.status]), [
    ['asset_plan', 'done'],
    ['bash', 'running'],
  ])
  assert.equal(toolItems[0].summary, 'Asset B')
  assert.equal(toolItems.some(i => i.toolName === 'ask_user'), false)
  assert.equal(withTools.body.value.items.filter(i => i.kind === 'question').length, 1)

  // Incremental cursor carries over completed tool status when tool/result arrives after tool/call cursor.
  sessions.get('ses_ext_1').push(
    { event: { seq: 10, time: 1_700_000_014_000, type: 'tool/result', data: { callId: 'call_t2', isError: false } } },
  )
  const inc = await callFetch('external-thread-messages', {
    botId: 'b1',
    threadId: 'thr_root_1',
    cursor: withTools.body.value.cursor,
    limit: 20,
    includeTools: true,
  })
  assert.equal(inc.body.ok, true)
  const updatedBash = inc.body.value.items.find(i => i.kind === 'tool' && i.toolName === 'bash')
  assert.ok(updatedBash, 'incremental cursor must emit updated tool status')
  assert.equal(updatedBash.status, 'done')

  // Reject sub-delegation thread, mismatched botId, and combined cursors.
  const subRes = await callFetch('external-thread-messages', { threadId: 'thr_sub_1' })
  assert.equal(subRes.body.ok, false)
  assert.equal(subRes.body.error?.code, 'bot/not-found')

  const mismatchRes = await callFetch('external-thread-messages', { botId: 'b2', threadId: 'thr_root_1' })
  assert.equal(mismatchRes.body.ok, false)
  assert.equal(mismatchRes.body.error?.code, 'bot/not-found')

  const bothCursors = await callFetch('external-thread-messages', {
    threadId: 'thr_root_1',
    cursor: initial.body.value.cursor,
    before: initial.body.value.olderCursor,
  })
  assert.equal(bothCursors.body.ok, false)
  assert.equal(bothCursors.body.error?.code, 'bot/invalid')

  // Default externalView without includeQuestions (used by MCP read_messages) omits ask_user items.
  const mcpView = await dkBots.listMessagesAfter('b1', { threadId: 'thr_root_1', limit: 20 })
  assert.equal(mcpView.items.some(i => i.kind === 'question'), false)
})

test('external-thread-send is owner-gated, uploads external images/files without fileUploads, prefers edgeAdminController, and enforces busy/question/archive/failure recovery', async (t) => {
  const { fakeAttachments } = await import('./fake-ctx.js')
  const { openCoordinationDb } = await import('../src/host/coordination-db.js')
  const dir = mkdtempSync(join(tmpdir(), 'dsb-ext-send-'))
  const db = openCoordinationDb({ path: join(dir, 'coordination.sqlite') })
  const attStore = fakeAttachments(dir)
  const PNG_1X1 = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  )
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  const home2 = mkdtempSync(join(tmpdir(), 'dsb-ext-send-rt-'))
  const extDirsBefore = new Set(readdirSync(tmpdir()).filter(n => n.startsWith(`ds-bot-ext-staged-${process.pid}-`)))
  const ctx2 = fakeContext()
  const routes = new Map()
  const origReg2 = ctx2.connection.fetch.register
  ctx2.connection.fetch.register = (options) => {
    routes.set(options.path, options)
    return origReg2(options)
  }
  const origGet2 = ctx2.get?.bind(ctx2)
  let onlyFileUploads = false
  ctx2.get = (key) => {
    if (onlyFileUploads) {
      if (key === 'fileUploads') return { uploadStream: async () => ({ receiptId: 'rcpt_1' }) }
      if (key === 'attachments') return undefined
    }
    return key === 'attachments' ? attStore : key === 'fileUploads' ? undefined : origGet2?.(key)
  }
  writeFileSync(join(home2, 'state.json'), JSON.stringify(baseState()))
  const rt2 = createRuntime(ctx2, { home: home2, memory: false })
  let ctx2Disposed = false
  t.after(async () => {
    if (!ctx2Disposed) await ctx2.dispose()
    rmSync(home2, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt2.load()
  const activeDb = rt2.coordDb ?? db
  rt2.coordDb = activeDb
  const apiRoute = routes.get('/api/bot')
  const uploadRoute = routes.get('/api/bot/upload')
  const callApi = async (endpoint, payload) => {
    const res = await apiRoute.fetch(new Request('http://dsh.internal/api/bot', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload }),
    }))
    return res.json()
  }
  const uploadRaw = async (bytes, { kind, name, mime }) => {
    const res = await uploadRoute.fetch(new Request('http://dsh.internal/api/bot/upload', {
      method: 'POST',
      headers: {
        'x-upload-kind': kind,
        'x-upload-target': 'external',
        'x-file-name': encodeURIComponent(name),
        'x-media-type': mime,
      },
      body: bytes,
    }))
    return res.json()
  }

  // channelCall refuses external-thread-send even with localDesktop: true
  const denied = await rt2.channelCall('external-thread-send', { threadId: 'thr_root_1', text: 'hi' }, undefined, { requestOrigin: 'http://dsh.internal', localDesktop: true })
  assert.equal(denied.ok, false)
  assert.equal(denied.error?.code, 'bot/refused')

  // Upload image and file with fileUploads absent (attachments service only)
  const imgUp = await uploadRaw(PNG_1X1, { kind: 'image', name: 'clip.png', mime: 'image/png' })
  assert.equal(imgUp.ok, true, JSON.stringify(imgUp.error))
  const fileUp = await uploadRaw(Buffer.from('%PDF-1.4\nhi\n'), { kind: 'file', name: 'spec.pdf', mime: 'application/pdf' })
  assert.equal(fileUp.ok, true, JSON.stringify(fileUp.error))

  // Prefer edgeAdminController.sendThreadMessage when present
  const adminCalls = []
  rt2.edgeAdminController = {
    sendThreadMessage: async (req) => {
      adminCalls.push(req)
      return { ok: true, runId: 'run_admin_1', rootWorkId: 'w_ext_run_admin_1', threadId: req.threadId, status: 'queued' }
    },
  }
  const sentViaAdmin = await callApi('external-thread-send', {
    botId: 'b1',
    threadId: 'thr_root_1',
    text: 'Here is the screenshot',
    images: [imgUp.value.id],
    files: [fileUp.value.id],
  })
  assert.equal(sentViaAdmin.ok, true, JSON.stringify(sentViaAdmin.error))
  assert.equal(adminCalls.length, 1)
  assert.equal(adminCalls[0].answeredBy, 'desktop')
  assert.equal(adminCalls[0].attachments.length, 2)
  assert.equal(adminCalls[0].attachments[0].kind, 'image')
  assert.equal(adminCalls[0].attachments[1].kind, 'file')

  // Fallback to rt.sendExternalMessage when edgeAdminController returns 404 (thread not in gateway DB)
  const imgUp2 = await uploadRaw(PNG_1X1, { kind: 'image', name: 'clip2.png', mime: 'image/png' })
  const fileUp2 = await uploadRaw(Buffer.from('hello world'), { kind: 'file', name: 'notes.txt', mime: 'text/plain' })
  rt2.edgeAdminController = {
    sendThreadMessage: async () => { throw Object.assign(new Error('External thread not found.'), { code: 'edge/not-found', status: 404 }) },
  }
  const sentFallback = await callApi('external-thread-send', {
    botId: 'b1',
    threadId: 'thr_root_1',
    text: '',
    images: [imgUp2.value.id],
    files: [fileUp2.value.id],
  })
  assert.equal(sentFallback.ok, true, JSON.stringify(sentFallback.error))
  const createdWork = activeDb.getWork(sentFallback.value.rootWorkId)
  assert.equal(createdWork.meta.external.answeredBy, 'desktop')
  const inboxRows = activeDb.listInbox(sentFallback.value.rootWorkId)
  assert.equal(inboxRows[0].payload.answeredBy, 'desktop')
  assert.equal(inboxRows[0].payload.images.length, 1)
  assert.equal(inboxRows[0].payload.files.length, 1)
  assert.match(inboxRows[0].bodyPreview, /clip2\.png/)

  // Busy thread returns 409 bot/stale
  const busyRes = await callApi('external-thread-send', { botId: 'b1', threadId: 'thr_root_1', text: 'second while running' })
  assert.equal(busyRes.ok, false)
  assert.equal(busyRes.error?.code, 'bot/stale')

  // Open user_question returns specific prompt refusal
  activeDb.addWait({ waitId: 'wt_open_q', workId: sentFallback.value.rootWorkId, kind: 'user_question', targetId: 'question:1', required: true, meta: { question: 'Choose?' } })
  const qRes = await callApi('external-thread-send', { botId: 'b1', threadId: 'thr_root_1', text: 'bypass q' })
  assert.equal(qRes.ok, false)
  assert.match(qRes.error?.message, /open question/i)

  // Archived thread returns not-found
  const archRes = await callApi('external-thread-send', { botId: 'b1', threadId: 'thr_archived', text: 'hi' })
  assert.equal(archRes.ok, false)
  assert.equal(archRes.error?.code, 'bot/not-found')

  // Disabled externalAccess returns bot/refused
  rt2.state.bots.b1.externalAccess = false
  const disRes = await callApi('external-thread-send', { botId: 'b1', threadId: 'thr_root_1', text: 'hi' })
  assert.equal(disRes.ok, false)
  assert.equal(disRes.error?.code, 'bot/refused')
  rt2.state.bots.b1.externalAccess = true

  // Failure restores claimed staged image so retry succeeds
  activeDb.resolveWait({ waitId: 'wt_open_q', status: 'resolved', resolution: { answer: 'ok' } })
  activeDb.stopWork(sentFallback.value.rootWorkId, { reason: 'done' })
  const imgUp3 = await uploadRaw(PNG_1X1, { kind: 'image', name: 'retry.png', mime: 'image/png' })
  let failOnce = true
  rt2.edgeAdminController = {
    sendThreadMessage: async (req) => {
      if (failOnce) {
        failOnce = false
        throw Object.assign(new Error('transient'), { code: 'bot/unavailable', status: 503 })
      }
      return { ok: true, runId: 'run_retry_ok', rootWorkId: 'w_ext_run_retry_ok', threadId: req.threadId, status: 'queued' }
    },
  }
  const failedSend = await callApi('external-thread-send', { botId: 'b1', threadId: 'thr_root_1', text: 'retry me', images: [imgUp3.value.id] })
  assert.equal(failedSend.ok, false)
  const retriedSend = await callApi('external-thread-send', { botId: 'b1', threadId: 'thr_root_1', text: 'retry me', images: [imgUp3.value.id] })
  assert.equal(retriedSend.ok, true, JSON.stringify(retriedSend.error))

  // External upload rejects when only fileUploads exists (without attachments service).
  onlyFileUploads = true
  const noAttUp = await uploadRaw(Buffer.from('no attachments'), { kind: 'file', name: 'x.txt', mime: 'text/plain' })
  assert.equal(noAttUp.ok, false)
  assert.equal(noAttUp.error?.code, 'bot/refused')
  onlyFileUploads = false

  // Fallback rt.sendExternalMessage 409 coordination/thread_busy maps to bot/stale.
  const origAdmin = rt2.edgeAdminController
  const origSendExternal = rt2.sendExternalMessage
  rt2.edgeAdminController = undefined
  rt2.sendExternalMessage = async () => {
    throw Object.assign(new Error('External thread ext:thr_root_1 already has an active run'), { code: 'coordination/thread_busy', status: 409 })
  }
  const fallbackBusy = await callApi('external-thread-send', { botId: 'b1', threadId: 'thr_root_1', text: 'race' })
  assert.equal(fallbackBusy.ok, false)
  assert.equal(fallbackBusy.error?.code, 'bot/stale')
  assert.equal(fallbackBusy.error?.message, 'This external conversation is already running.')
  rt2.edgeAdminController = origAdmin
  rt2.sendExternalMessage = origSendExternal

  // extUploadDir created during external uploads is removed on dispose.
  const createdExtDirs = readdirSync(tmpdir()).filter(n => n.startsWith(`ds-bot-ext-staged-${process.pid}-`) && !extDirsBefore.has(n))
  assert.equal(createdExtDirs.length, 1)
  ctx2Disposed = true
  await ctx2.dispose()
  const remainingExtDirs = readdirSync(tmpdir()).filter(n => createdExtDirs.includes(n))
  assert.deepEqual(remainingExtDirs, [])
})
