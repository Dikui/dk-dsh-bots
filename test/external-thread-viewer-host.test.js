import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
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
  const trustedRequests = new WeakSet()
  ctx.connection.verifyLocalDesktop = req => trustedRequests.has(req)

  const pageMap = sessions ?? new Map()
  ctx.sessionController = {
    ...(ctx.sessionController ?? {}),
    page: async ({ address, beforeSeq, throughSeq, maxMessages = 100 }) => {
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

  const callFetch = async (endpoint, payload, { trusted = true, headers = {} } = {}) => {
    const req = new Request('http://dsh.internal/api/bot', {
      method: 'POST',
      headers: { host: '127.0.0.1:7000', 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ endpoint, payload }),
    })
    if (trusted) trustedRequests.add(req)
    const res = await route.fetch(req)
    const body = await res.json()
    return { status: res.status, body }
  }

  return { ctx, rt, callFetch }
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

test('external-threads routes reject unverified HTTP requests with 403', async (t) => {
  const { rt, callFetch } = setupRuntime(t, { initialState: baseState() })
  await rt.load()

  for (const endpoint of ['external-threads-list', 'external-thread-messages']) {
    const payload = endpoint === 'external-thread-messages' ? { threadId: 'thr_root_1' } : {}
    const unverified = await callFetch(endpoint, payload, { trusted: false })
    assert.equal(unverified.status, 403)
    assert.equal(unverified.body.error?.code, 'bot/refused')

    const spoofed = await callFetch(endpoint, payload, {
      trusted: false,
      headers: { host: 'evil.example', origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' },
    })
    assert.equal(spoofed.status, 403)

    const proxied = await callFetch(endpoint, payload, {
      trusted: true,
      headers: { 'x-forwarded-for': '203.0.113.10' },
    })
    assert.equal(proxied.status, 403)
  }
})

test('only a live same-origin Web owner can read external threads without desktop access', async (t) => {
  const { ctx, rt, callFetch } = setupRuntime(t, {
    initialState: baseState(), sessions: new Map([['ses_ext_1', makeSessionEvents([])]]),
  })
  await rt.load()
  const headers = { host: 'server.test:3080', origin: 'http://server.test:3080', 'sec-fetch-site': 'same-origin', cookie: 'session=test' }
  const web = (endpoint, payload, extra = {}) => callFetch(endpoint, payload, { trusted: false, headers: { ...headers, ...extra } })
  const controller = new AbortController()
  const owner = { principal: { kind: 'owner' }, signal: controller.signal }
  ctx.connection.admit = request => request.headers.get('cookie') === 'session=test' ? { peer: owner } : { rejection: 401 }
  const list = await web('external-threads-list', { botId: 'b1' })
  assert.deepEqual(list.body.value.threads.map(x => x.threadId), ['thr_root_1'])
  const messages = await web('external-thread-messages', { threadId: 'thr_root_1' })
  assert.equal(messages.body.ok, true)
  for (const endpoint of ['edge-admin-threads-list', 'workerCommand', 'update-bot']) {
    assert.equal((await web(endpoint, { externalAccess: true })).status, 403)
  }
  for (const endpoint of ['external-threads-list', 'external-thread-messages']) {
    for (const extra of [{ cookie: '' }, { origin: 'https://other.test' }, { origin: 'null' },
      { 'sec-fetch-site': 'cross-site' }, { 'x-forwarded-for': '192.0.2.1' }]) {
      assert.equal((await web(endpoint, { webThreadReader: true, localDesktop: true }, extra)).status, 403)
    }
  }
  controller.abort()
  assert.equal((await web('external-threads-list', {})).status, 403)
  for (const admit of [undefined, () => { throw new Error('unavailable') }, () => ({ rejection: 403 }),
    () => ({ peer: { principal: { kind: 'guest' }, signal: new AbortController().signal } })]) {
    ctx.connection.admit = admit
    assert.equal((await web('external-thread-messages', { threadId: 'thr_root_1' })).status, 403)
  }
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
