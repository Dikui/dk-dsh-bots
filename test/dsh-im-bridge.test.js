import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createRuntime } from '../index.js'
import { evaluateTool, HARD_CONFLICT_TOOLS } from '../src/host/bot-access-policy.js'
import {
  BRIDGE_OWNER,
  buildCardElements,
  DSH_IM_TOOLS,
  isPrivateOutboundBlocked,
  resolveDshImTargetSession,
  resolveSatoriBotIds,
  withoutSessionOption,
} from '../src/host/im/dsh-im-bridge.js'
import { adapters } from '../src/host/im/platforms/index.js'
import { fakeContext } from './fake-ctx.js'

function createDshImMock(ctx, { bots = [] } = {}) {
  const sources = new Map()
  const providedLog = []
  const withdrawnLog = []
  const sends = []
  const streams = []
  const sessionCalls = []
  const storedMessages = new Map()
  let msgSeq = 0
  let streamSeq = 0

  const sessions = new Proxy({
    ensure: async (...args) => {
      sessionCalls.push({ method: 'ensure', args })
      throw new Error('NON-NEGOTIABLE INVARIANT VIOLATED: ctx.im.sessions.ensure must never be called')
    },
    deliver: async (...args) => {
      sessionCalls.push({ method: 'deliver', args })
      throw new Error('ctx.im.sessions.deliver must never be called')
    },
    bind: async (...args) => {
      sessionCalls.push({ method: 'bind', args })
      throw new Error('ctx.im.sessions.bind must never be called')
    },
    reset: async (...args) => {
      sessionCalls.push({ method: 'reset', args })
      throw new Error('ctx.im.sessions.reset must never be called')
    },
    get: (...args) => {
      sessionCalls.push({ method: 'get', args })
      return undefined
    },
    list: () => [],
    forChat: () => [],
  }, {
    set(_target, prop, value) {
      sessionCalls.push({ method: `set:${String(prop)}`, args: [value] })
      throw new Error(`ctx.im.sessions.${String(prop)} must never be mutated`)
    },
  })

  const im = {
    sources: {
      provide(input) {
        if (!input?.id || !input?.bot) throw new Error('id and bot required')
        if (sources.has(input.id)) throw new Error(`duplicate source id ${input.id}`)
        if ('dispatch' in input && input.dispatch !== undefined) {
          throw new Error('bridge must never register a hosted dsh-im dispatcher')
        }
        const entry = {
          id: input.id,
          bot: input.bot,
          writable: input.writable ?? false,
          store: input.store ?? 'all',
        }
        sources.set(input.id, entry)
        providedLog.push(entry)
        let active = true
        return () => {
          if (!active) return
          active = false
          sources.delete(input.id)
          withdrawnLog.push(entry.id)
        }
      },
      get: id => sources.get(id),
      list: () => [...sources.values()],
    },
    sessions,
    history: {
      get: key => storedMessages.get(key),
      after: () => [],
      before: () => [],
      latest: () => undefined,
    },
    outputs: {
      register: () => () => {},
      get: () => undefined,
    },
    async send(chatKey, content, options = {}) {
      assert.equal(Object.hasOwn(options, 'session'), false, 'ctx.im.send must NEVER receive options.session')
      const id = `dsh-sent-${++msgSeq}`
      const record = { chatKey, content, options: { ...options }, id }
      sends.push(record)
      return {
        status: 'confirmed',
        handle: { id, chat: chatKey },
        message: { key: `${chatKey}|${id}` },
      }
    },
    async stream(chatKey, options = {}) {
      assert.equal(Object.hasOwn(options, 'session'), false, 'ctx.im.stream must NEVER receive options.session')
      const id = `dsh-stream-${++streamSeq}`
      const updates = []
      let closedWith
      let aborted = false
      const entry = { id, chatKey, options: { ...options }, updates, get closedWith() { return closedWith }, get aborted() { return aborted } }
      streams.push(entry)
      const donePromise = Promise.resolve({ handle: { id } })
      return {
        state: 'open',
        handle: { id },
        strategy: 'edit',
        done: donePromise,
        async update(fragment) {
          updates.push(fragment)
        },
        async close(finalFragment) {
          closedWith = finalFragment
          return { status: 'confirmed', handle: { id } }
        },
        async abort() {
          aborted = true
        },
      }
    },
    status: () => ({
      bots: bots.map(b => ({ ...b })),
      sources: [...sources.values()],
      sessions: [],
      pendingDeliveries: 0,
      pendingMessages: 0,
      recent: [],
    }),
  }

  const baseGet = ctx.get
  ctx.get = name => (name === 'im' ? im : baseGet(name))
  ctx.bots = bots

  const dispatchMessage = async (event) => {
    const key = event?.message?.key
    if (key) storedMessages.set(key, event.message)
    const handlers = ctx.listeners.get('im/message') ?? []
    let fallbackCalled = false
    const chain = handlers.reduceRight(
      (nextFn, listener) => () => listener(event, nextFn),
      async () => {
        fallbackCalled = true
        return { kind: 'ignored', reason: 'fallback' }
      },
    )
    const outcome = await chain()
    return { outcome, fallbackCalled }
  }

  const emitInteraction = (channel, event) => {
    for (const listener of ctx.listeners.get(channel) ?? []) {
      listener(event)
    }
  }

  return {
    im,
    bots,
    sources,
    providedLog,
    withdrawnLog,
    sends,
    streams,
    sessionCalls,
    storedMessages,
    dispatchMessage,
    emitInteraction,
  }
}

async function setupHarness({ dshImBots = [], supportsInject = false, privacyApprovals = new Set(), omitImService = false, durableMode = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-dsh-im-'))
  const vaultDir = join(home, 'vault-work')
  mkdirSync(vaultDir, { recursive: true })
  const seed = {
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Alpha', role: 'Lead', sessionId: 'a', createdAt: 1 },
      v: { id: 'v', name: 'Vault', role: 'Private assistant', sessionId: 'v', private: true, workDir: vaultDir, createdAt: 2 },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Team Room',
        members: ['a'],
        sessionId: 'r1-s1',
        createdAt: 1,
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))

  const ctx = fakeContext()
  const prompts = []
  const agents = new Map()
  const flushedSessions = new Set()
  const agentOf = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        session: { id, header: {}, requestHeader: () => undefined },
        followup() {},
        steer() {},
        cancel() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        async whenIdle() {},
      })
    }
    return agents.get(id)
  }

  const baseGet = ctx.get
  ctx.get = name => (name === 'agents' ? agents : baseGet(name))

  const injectCallbacks = []
  if (supportsInject) {
    ctx.inject = (deps, cb) => {
      if (Array.isArray(deps) && deps.includes('im')) {
        injectCallbacks.push(cb)
        if (!omitImService && ctx.get('im') !== undefined) cb(ctx)
      }
    }
  }

  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (request) => {
        prompts.push(request)
        const targetSid = agentOf(request.sessionId).session.id
        const session = agentOf(targetSid).session
        if (!Array.isArray(session.promptEvents)) {
          session.promptEvents = []
          session.snapshotEvents = () => [...session.promptEvents]
        }
        if (durableMode) {
          session.promptEvents.push({
            type: 'user/message',
            data: { content: request.content, source: { kind: 'user', rpcId: request.requestId } },
          })
          flushedSessions.add(targetSid)
        }
        return { ok: true }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
    sessions: {
      flush: async (sid) => {
        if (!durableMode) return false
        flushedSessions.add(sid)
        return true
      },
    },
  })

  const dsh = omitImService ? undefined : createDshImMock(ctx, { bots: dshImBots })

  let feishuLegacyStarts = 0
  const realFeishu = adapters.feishu
  adapters.feishu = {
    id: 'feishu',
    buttons: true,
    async check() { return { account: { id: 'app-1', name: 'FeishuBot' } } },
    connect() {
      feishuLegacyStarts += 1
      return {
        send: async () => ({ messageId: 'legacy-1' }),
        typing: async () => {},
        stop: () => {},
      }
    },
  }

  const rt = createRuntime(ctx, { home })
  await rt.load()

  rt.isPrivacyApproval = id => privacyApprovals.has(id)
  const approvalsList = []
  rt.approvalsView = () => [...approvalsList]
  const answeredApprovals = []
  rt.answerApproval = (id, decision) => { answeredApprovals.push({ id, decision }) }
  const answeredViews = []
  const prevAnswerView = rt.answerView.bind(rt)
  rt.answerView = async (sessionId, viewId, action, values, requestId) => {
    answeredViews.push({ sessionId, viewId, action, values, requestId })
    const session = agentOf(sessionId).session
    if (!Array.isArray(session.promptEvents)) {
      session.promptEvents = []
      session.snapshotEvents = () => [...session.promptEvents]
    }
    let res
    try {
      res = await prevAnswerView(sessionId, viewId, action, values, requestId)
    } catch {
      res = true
    }
    if (requestId && durableMode && !session.promptEvents.some(ev => ev?.data?.source?.rpcId === requestId)) {
      session.promptEvents.push({ type: 'user/message', data: { source: { kind: 'user', rpcId: requestId } } })
    }
    if (rt.state.views?.[sessionId]?.id === viewId) {
      delete rt.state.views[sessionId]
    }
    return res
  }
  const answeredQuestions = []
  const prevAnswerQuestion = rt.answerQuestion.bind(rt)
  rt.answerQuestion = async (sessionId, qId, values, requestId) => {
    answeredQuestions.push({ sessionId, qId, values, requestId })
    const session = agentOf(sessionId).session
    if (!Array.isArray(session.promptEvents)) {
      session.promptEvents = []
      session.snapshotEvents = () => [...session.promptEvents]
    }
    let res
    try {
      res = await prevAnswerQuestion(sessionId, qId, values, requestId)
    } catch {
      res = true
    }
    if (requestId && durableMode && !session.promptEvents.some(ev => ev?.data?.source?.rpcId === requestId)) {
      session.promptEvents.push({ type: 'user/message', data: { source: { kind: 'user', rpcId: requestId } } })
    }
    if (rt.state.questions?.[sessionId]?.id === qId) {
      delete rt.state.questions[sessionId]
    }
    return res
  }

  const emitSessionEvent = (sessionId, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type, data, time: Date.now() })
    }
  }

  const triggerInjectIm = (bots = []) => {
    const mocked = createDshImMock(ctx, { bots })
    for (const cb of injectCallbacks) cb(ctx)
    return mocked
  }

  const cleanup = async () => {
    adapters.feishu = realFeishu
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }

  return {
    ctx,
    rt,
    home,
    dsh,
    prompts,
    approvalsList,
    answeredApprovals,
    answeredViews,
    answeredQuestions,
    emitSessionEvent,
    triggerInjectIm,
    getFeishuLegacyStarts: () => feishuLegacyStarts,
    setDurableMode: (v) => { durableMode = Boolean(v) },
    agentOf,
    cleanup,
  }
}

test('dsh-im bridge syncs sources.provide rules on config changes, suppresses legacy runners, and disposes via ctx.effect', async () => {
  const mountedBot = { id: 'lark:cli_test1', platform: 'lark', selfId: 'ou_bot1', status: 1 }
  const h = await setupHarness({ dshImBots: [mountedBot] })
  try {
    const conn = await h.rt.imEndpoint('im-add', {
      platform: 'feishu',
      botId: 'a',
      fields: { domain: 'feishu', appId: 'cli_test1', appSecret: 'sec-1234' },
    })
    await delay(20)
    await h.rt.imWhenIdle()

    assert.equal(h.getFeishuLegacyStarts(), 0, 'legacy feishu runner must stay suppressed when dsh-im mounts the bot')
    assert.equal(h.dsh.sources.get(`dk-dsh-bots:${conn.id}`)?.bot, 'lark:cli_test1')
    assert.equal(h.rt.imStatusView()[conn.id]?.state, 'ready')

    // Disable connection -> withdraws sources rule.
    await h.rt.imEndpoint('im-update', { id: conn.id, enabled: false })
    await delay(20)
    assert.equal(h.dsh.sources.get(`dk-dsh-bots:${conn.id}`), undefined, 'disabling withdraws admission rule')
    assert.equal(h.rt.imStatusView()[conn.id]?.state, 'off')

    // Re-enable connection -> re-provides sources rule.
    await h.rt.imEndpoint('im-update', { id: conn.id, enabled: true })
    await delay(20)
    assert.equal(h.dsh.sources.get(`dk-dsh-bots:${conn.id}`)?.bot, 'lark:cli_test1', 're-enabling re-syncs rule')

    // Remove connection -> withdraws rule cleanly.
    await h.rt.imEndpoint('im-remove', { id: conn.id })
    await delay(20)
    assert.equal(h.dsh.sources.get(`dk-dsh-bots:${conn.id}`), undefined, 'removing withdraws admission rule')

    // Re-add and verify ctx.dispose() tears down via ctx.effect.
    const conn2 = await h.rt.imEndpoint('im-add', {
      platform: 'feishu',
      botId: 'a',
      fields: { domain: 'feishu', appId: 'cli_test1', appSecret: 'sec-5678' },
    })
    await delay(20)
    assert.equal(h.dsh.sources.get(`dk-dsh-bots:${conn2.id}`)?.bot, 'lark:cli_test1')
    assert.equal(h.dsh.sessionCalls.length, 0, 'ctx.im.sessions must never be called')
  } finally {
    await h.cleanup()
  }
  assert.ok(h.dsh.withdrawnLog.length >= 3, 'ctx.effect disposal must withdraw remaining provided sources')
  assert.equal(h.dsh.sources.size, 0)
})

test('dsh-im bridge attaches lazily via ctx.inject when im arrives later, and stays inactive when absent', async () => {
  const h = await setupHarness({ supportsInject: true, omitImService: true })
  try {
    const conn = await h.rt.imEndpoint('im-add', {
      platform: 'feishu',
      botId: 'a',
      fields: { domain: 'feishu', appId: 'cli_lazy', appSecret: 'sec-1234' },
    })
    await delay(20)
    assert.equal(h.getFeishuLegacyStarts(), 1, 'without ctx.im, legacy runner operates normally')

    const lateDsh = h.triggerInjectIm([{ id: 'lark:cli_lazy', platform: 'lark', selfId: 'ou_lazy', status: 1 }])
    await delay(20)
    await h.rt.imEndpoint('im-update', { id: conn.id, enabled: true })
    await delay(20)
    assert.equal(lateDsh.sources.get(`dk-dsh-bots:${conn.id}`)?.bot, 'lark:cli_lazy')
    assert.equal(lateDsh.sessionCalls.length, 0)
  } finally {
    await h.cleanup()
  }
})

test('inbound im/message waterfall passes next() for unmanaged chats, routes across part rollovers via threadCurrentOfPart, and dedupes duplicates', async () => {
  const mountedBot = { id: 'lark:cli_route', platform: 'lark', selfId: 'ou_self', status: 1 }
  const h = await setupHarness({ dshImBots: [mountedBot] })
  try {
    const conn = await h.rt.imEndpoint('im-add', {
      platform: 'feishu',
      botId: 'a',
      fields: { domain: 'feishu', appId: 'cli_route', appSecret: 'sec-1234' },
    })
    h.rt.state.im.connections[conn.id].paired.push({ id: 'u1', name: 'Alice', at: 1 })

    // Simulate part rollover on Bot `a`: part-1 (`a`) -> part-2 (`a-p2`).
    const botA = h.rt.botOf('a')
    botA.segments = [{ sessionId: 'a', part: 1, status: 'archived', startedAt: 1, endedAt: 2 }]
    botA.sessionId = 'a-p2'
    h.rt.chatOwners.delete('a')
    h.rt.chatOwners.set('a-p2', 'a')
    h.rt.pastOwners.set('a', { botId: 'a', part: 1 })

    // Direct helper check for threadCurrentOfPart + resolveSession across rolled-over parts.
    const resolvedTarget = resolveDshImTargetSession(h.rt, { botId: 'a' }, 'a')
    assert.equal(resolvedTarget?.activeSessionId, 'a-p2')
    assert.equal(resolvedTarget?.sessionInfo?.botId, 'a')

    // Group room part rollover check (`r1` -> `r1-s2`).
    const room = h.rt.roomOf('r1')
    room.sessionId = 'r1-s2'
    h.rt.roomOwners.delete('r1-s1')
    h.rt.roomOwners.set('r1-s2', 'r1')
    const resolvedRoom = resolveDshImTargetSession(h.rt, { roomId: 'r1' })
    assert.equal(resolvedRoom?.activeSessionId, 'r1-s2')
    assert.equal(resolvedRoom?.sessionInfo?.roomId, 'r1')

    await h.rt.save()

    // 1. Unmanaged bot must pass through to next().
    const unmanaged = await h.dsh.dispatchMessage({
      bot: { id: 'lark:other_bot', platform: 'lark', selfId: 'ou_other', status: 1 },
      source: { id: 'other-plugin:1', bot: 'lark:other_bot', writable: true, store: 'all' },
      message: {
        key: 'lark:other_bot|m0',
        seq: 1,
        chat: { key: 'lark:other_bot|dm1', bot: 'lark:other_bot', ref: { id: 'dm1', type: 'direct' }, source: 'other-plugin:1' },
        sender: { id: 'u1', name: 'Alice', self: false },
        content: { type: 'message', attrs: {}, children: [{ type: 'text', attrs: { content: 'hi' }, children: [] }] },
        text: 'hi',
        mentions: { self: false, all: false, users: [] },
        addressed: true,
        time: Date.now(),
        via: 'platform',
      },
    })
    assert.equal(unmanaged.fallbackCalled, true, 'unmanaged dsh-im message must pass to next()')

    // 2. Unmentioned group message passes next().
    const unmentioned = await h.dsh.dispatchMessage({
      bot: mountedBot,
      source: h.dsh.sources.get(`dk-dsh-bots:${conn.id}`),
      message: {
        key: 'lark:cli_route|m_group_unmentioned',
        seq: 2,
        chat: { key: 'lark:cli_route|oc_g1', bot: 'lark:cli_route', ref: { id: 'oc_g1', type: 'group', name: 'G1' }, source: `dk-dsh-bots:${conn.id}` },
        sender: { id: 'u1', name: 'Alice', self: false },
        content: { type: 'message', attrs: {}, children: [{ type: 'text', attrs: { content: 'chatter' }, children: [] }] },
        text: 'chatter',
        mentions: { self: false, all: false, users: [] },
        addressed: false,
        time: Date.now(),
        via: 'platform',
      },
    })
    assert.equal(unmentioned.fallbackCalled, true)

    // 3. Admitted DM routes to current active part session `a-p2`, strips self-at, handles quote, and dedupes concurrent + repeated key deliveries.
    const inboundEvent = {
      bot: mountedBot,
      source: h.dsh.sources.get(`dk-dsh-bots:${conn.id}`),
      message: {
        key: 'lark:cli_route|msg_100',
        seq: 3,
        chat: { key: 'lark:cli_route|oc_dm1', bot: 'lark:cli_route', ref: { id: 'oc_dm1', type: 'direct', name: 'Alice' }, source: `dk-dsh-bots:${conn.id}` },
        thread: { id: 'th_1', root: 'msg_root' },
        referrer: { rawReplyToken: 'tok-ref-1' },
        sender: { id: 'u1', name: 'Alice', self: false },
        content: {
          type: 'message',
          attrs: {},
          children: [
            { type: 'at', attrs: { id: 'ou_self', name: 'Bot' }, children: [] },
            { type: 'text', attrs: { content: ' hello rolled part' }, children: [] },
          ],
        },
        text: '@Bot hello rolled part',
        quote: { key: 'lark:cli_route|msg_q0', text: 'earlier context' },
        mentions: { self: true, all: false, users: [] },
        addressed: true,
        time: Date.now(),
        via: 'platform',
      },
    }

    const [first, duplicateInFlight] = await Promise.all([
      h.dsh.dispatchMessage(inboundEvent),
      h.dsh.dispatchMessage(inboundEvent),
    ])
    assert.equal(first.fallbackCalled, false)
    assert.deepEqual(first.outcome, { kind: 'handled', by: BRIDGE_OWNER, sessions: ['a-p2'] })
    assert.deepEqual(duplicateInFlight.outcome, { kind: 'handled', by: BRIDGE_OWNER, sessions: ['a-p2'] })
    assert.equal(h.prompts.length, 1, 'concurrent redelivery must prompt only once')

    // Repeat after durable save -> still deduped and returns handled + active session.
    const repeatAfter = await h.dsh.dispatchMessage(inboundEvent)
    assert.deepEqual(repeatAfter.outcome, { kind: 'handled', by: BRIDGE_OWNER, sessions: ['a-p2'] })
    assert.equal(h.prompts.length, 1, 'post-save redelivery must stay idempotent')
    assert.ok(h.prompts[0].content[0].text.includes('earlier context'))
    assert.ok(h.prompts[0].content[0].text.includes('hello rolled part'))

    // 4. Outbound Bot reply publishes via ctx.im.send WITHOUT options.session.
    const reqId = h.prompts[0].requestId
    h.emitSessionEvent('a-p2', 'turn/start', { turn: 1 })
    h.emitSessionEvent('a-p2', 'user/message', { source: { kind: 'user', rpcId: reqId }, content: [{ type: 'text', text: 'hello' }] })
    h.emitSessionEvent('a-p2', 'assistant/message', {
      turn: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Reply from part 2' }] },
    })
    await h.rt.imWhenIdle()

    assert.equal(h.dsh.sends.length, 1)
    assert.equal(h.dsh.sends[0].chatKey, 'lark:cli_route|oc_dm1')
    assert.equal(Object.hasOwn(h.dsh.sends[0].options, 'session'), false)
    assert.equal(h.dsh.sends[0].options.thread, 'th_1')
    assert.deepEqual(h.dsh.sends[0].options.referrer, { rawReplyToken: 'tok-ref-1' })
    assert.equal(h.dsh.sends[0].content[0].attrs.content, 'Reply from part 2')
    assert.equal(h.dsh.sessionCalls.length, 0)
  } finally {
    await h.cleanup()
  }
})

test('outbound streaming uses ctx.im.stream without options.session and aborts if turn mixes with non-IM work', async () => {
  const mountedBot = { id: 'lark:cli_stream', platform: 'lark', selfId: 'ou_stream', status: 1 }
  const h = await setupHarness({ dshImBots: [mountedBot] })
  try {
    const conn = await h.rt.imEndpoint('im-add', {
      platform: 'feishu',
      botId: 'a',
      fields: { domain: 'feishu', appId: 'cli_stream', appSecret: 'sec-1234' },
    })
    h.rt.state.im.connections[conn.id].stream = true
    h.rt.state.im.connections[conn.id].paired.push({ id: 'u1', name: 'Alice', at: 1 })
    await h.rt.save()

    await h.dsh.dispatchMessage({
      bot: mountedBot,
      source: h.dsh.sources.get(`dk-dsh-bots:${conn.id}`),
      message: {
        key: 'lark:cli_stream|m_s1',
        seq: 1,
        chat: { key: 'lark:cli_stream|dm_s', bot: 'lark:cli_stream', ref: { id: 'dm_s', type: 'direct' }, source: `dk-dsh-bots:${conn.id}` },
        sender: { id: 'u1', name: 'Alice', self: false },
        content: { type: 'message', attrs: {}, children: [{ type: 'text', attrs: { content: 'stream me' }, children: [] }] },
        text: 'stream me',
        mentions: { self: true, all: false, users: [] },
        addressed: true,
        time: Date.now(),
        via: 'platform',
      },
    })

    const reqId = h.prompts[0].requestId
    h.emitSessionEvent('a', 'turn/start', { turn: 1 })
    h.emitSessionEvent('a', 'user/message', { source: { kind: 'user', rpcId: reqId }, content: [{ type: 'text', text: 'stream me' }] })
    h.emitSessionEvent('a', 'assistant/attempt', { turn: 1, stream: [{ kind: 'text', text: 'Partial...' }] })
    h.emitSessionEvent('a', 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Complete final answer' }] } })
    await h.rt.imWhenIdle()

    assert.equal(h.dsh.streams.length, 1)
    assert.equal(Object.hasOwn(h.dsh.streams[0].options, 'session'), false)
    assert.equal(h.dsh.streams[0].updates.length, 1)
    assert.equal(h.dsh.streams[0].updates[0].attrs.content, 'Partial...')
    assert.equal(h.dsh.streams[0].closedWith.attrs.content, 'Complete final answer')
    assert.equal(h.dsh.sends.length, 0, 'stream close avoids duplicate ctx.im.send for text-only reply')

    // Now simulate a new turn where non-IM input mixes mid-turn -> stream aborts and nothing leaks.
    await h.dsh.dispatchMessage({
      bot: mountedBot,
      source: h.dsh.sources.get(`dk-dsh-bots:${conn.id}`),
      message: {
        key: 'lark:cli_stream|m_s2',
        seq: 2,
        chat: { key: 'lark:cli_stream|dm_s', bot: 'lark:cli_stream', ref: { id: 'dm_s', type: 'direct' }, source: `dk-dsh-bots:${conn.id}` },
        sender: { id: 'u1', name: 'Alice', self: false },
        content: { type: 'message', attrs: {}, children: [{ type: 'text', attrs: { content: 'second' }, children: [] }] },
        text: 'second',
        mentions: { self: true, all: false, users: [] },
        addressed: true,
        time: Date.now(),
        via: 'platform',
      },
    })
    const reqId2 = h.prompts[1].requestId
    h.emitSessionEvent('a', 'turn/start', { turn: 2 })
    h.emitSessionEvent('a', 'user/message', { source: { kind: 'user', rpcId: reqId2 }, content: [{ type: 'text', text: 'second' }] })
    h.emitSessionEvent('a', 'assistant/attempt', { turn: 2, stream: [{ kind: 'text', text: 'Draft 2...' }] })
    await delay(10)
    // Inject non-IM API message mixing the turn!
    h.emitSessionEvent('a', 'user/message', { source: { kind: 'user', rpcId: 'api:key1:1' }, content: [{ type: 'text', text: 'private desktop msg' }] })
    h.emitSessionEvent('a', 'assistant/message', { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'SECRET MIXED REPLY' }] } })
    await h.rt.imWhenIdle()

    assert.equal(h.dsh.sends.some(s => JSON.stringify(s.content).includes('SECRET MIXED REPLY')), false)
  } finally {
    await h.cleanup()
  }
})

test('private Bot outbound blocking and privacy approval notices + im/button/select/check refusal work under dsh-im', async () => {
  const privacyApprovals = new Set(['apr-priv-1'])
  const mountedBot = { id: 'lark:cli_priv', platform: 'lark', selfId: 'ou_priv', status: 1 }
  const h = await setupHarness({ dshImBots: [mountedBot], privacyApprovals })
  try {
    const conn = await h.rt.imEndpoint('im-add', {
      platform: 'feishu',
      botId: 'v',
      fields: { domain: 'feishu', appId: 'cli_priv', appSecret: 'sec-1234' },
    })
    h.rt.state.im.connections[conn.id].paired.push({ id: 'u1', name: 'Owner', at: 1 })
    await h.rt.save()

    // Direct unit check on isPrivateOutboundBlocked.
    const mixedSet = new Set(['v'])
    assert.deepEqual(
      isPrivateOutboundBlocked(h.rt, { sessionId: 'v', mixed: mixedSet, origin: { conn, chatKey: 'dm_v', binding: 'bot:v', senderId: 'u1' } }),
      { blocked: true, reason: 'mixed-turn' },
    )
    assert.deepEqual(
      isPrivateOutboundBlocked(h.rt, { sessionId: 'v', origin: { conn, chatKey: 'dm_v', binding: 'bot:a', senderId: 'u1' } }),
      { blocked: true, reason: 'private-cross-bot-blocked' },
    )
    assert.deepEqual(
      isPrivateOutboundBlocked(h.rt, { privacy: true, entry: { id: 'apr-priv-1' } }),
      { blocked: true, reason: 'privacy-approval', allowNoticeOnly: true },
    )

    // Deliver a clean paired IM message to private Bot `v`.
    await h.dsh.dispatchMessage({
      bot: mountedBot,
      source: h.dsh.sources.get(`dk-dsh-bots:${conn.id}`),
      message: {
        key: 'lark:cli_priv|m_p1',
        seq: 1,
        chat: { key: 'lark:cli_priv|dm_v', bot: 'lark:cli_priv', ref: { id: 'dm_v', type: 'direct' }, source: `dk-dsh-bots:${conn.id}` },
        sender: { id: 'u1', name: 'Owner', self: false },
        content: { type: 'message', attrs: {}, children: [{ type: 'text', attrs: { content: 'check vault' }, children: [] }] },
        text: 'check vault',
        mentions: { self: true, all: false, users: [] },
        addressed: true,
        time: Date.now(),
        via: 'platform',
      },
    })
    const reqId = h.prompts[0].requestId
    h.emitSessionEvent('v', 'turn/start', { turn: 1 })
    h.emitSessionEvent('v', 'user/message', { source: { kind: 'user', rpcId: reqId }, content: [{ type: 'text', text: 'check vault' }] })

    // Open a privacy approval on `v` -> must leak NO reason/detail/buttons to IM.
    const privEntry = {
      id: 'apr-priv-1',
      botId: 'v',
      privacy: true,
      tool: 'read_file',
      reason: 'SUPER SECRET FILE PATH /Users/secret/keys.pem',
      detail: { text: 'PRIVATE SECRET DETAIL' },
    }
    h.approvalsList.push(privEntry)
    await h.rt.save()
    await h.rt.imWhenIdle()

    assert.equal(h.dsh.sends.length, 1)
    const sentStr = JSON.stringify(h.dsh.sends[0].content)
    assert.equal(sentStr.includes('SUPER SECRET'), false)
    assert.equal(sentStr.includes('PRIVATE SECRET DETAIL'), false)
    assert.equal(h.dsh.sends[0].content.some(el => el.type === 'button-group' || el.type === 'select' || el.type === 'input'), false,
      'privacy approval notice must be strictly buttonless')

    const dshChat = { key: 'lark:cli_priv|dm_v', bot: 'lark:cli_priv', ref: { id: 'dm_v', type: 'direct' }, source: `dk-dsh-bots:${conn.id}` }

    // Attempt im/button, im/select, and im/check to approve privacy approval -> ALL hard-refused.
    h.dsh.emitInteraction('im/button', {
      id: 'p:apr-priv-1:allow',
      data: 'p:apr-priv-1:allow',
      chat: dshChat,
      user: { id: 'u1', name: 'Owner' },
      bot: mountedBot,
      time: Date.now(),
      raw: { id: 'btn-priv-1', respond: () => {} },
    })
    h.dsh.emitInteraction('im/select', {
      id: 'a:apr-priv-1',
      values: ['allow'],
      chat: dshChat,
      user: { id: 'u1', name: 'Owner' },
      bot: mountedBot,
      time: Date.now(),
      raw: { id: 'sel-priv-1' },
    })
    h.dsh.emitInteraction('im/check', {
      id: 'p:apr-priv-1',
      checked: true,
      chat: dshChat,
      user: { id: 'u1', name: 'Owner' },
      bot: mountedBot,
      time: Date.now(),
      raw: { id: 'chk-priv-1' },
    })
    await h.rt.imWhenIdle()

    assert.equal(h.answeredApprovals.length, 0, 'IM interactions must NEVER approve privacy approvals')
    assert.ok(h.dsh.sends.slice(1).every(s => !JSON.stringify(s.content).includes('SUPER SECRET')))

    // Non-IM desktop turn on private Bot `v` -> outbound reply completely blocked/withheld.
    h.emitSessionEvent('v', 'turn/start', { turn: 2 })
    h.emitSessionEvent('v', 'user/message', { source: { kind: 'user', rpcId: 'desktop:1' }, content: [{ type: 'text', text: 'desktop query' }] })
    h.emitSessionEvent('v', 'assistant/message', { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'PRIVATE DESKTOP ANSWER' }] } })
    await h.rt.imWhenIdle()

    assert.equal(h.dsh.sends.some(s => JSON.stringify(s.content).includes('PRIVATE DESKTOP ANSWER')), false)
  } finally {
    await h.cleanup()
  }
})

test('im/button, im/select, and im/check handle published Bot questions, views, forms, and normal approvals', async () => {
  const mountedBot = { id: 'lark:cli_inter', platform: 'lark', selfId: 'ou_inter', status: 1 }
  const h = await setupHarness({ dshImBots: [mountedBot] })
  try {
    const conn = await h.rt.imEndpoint('im-add', {
      platform: 'feishu',
      botId: 'a',
      fields: { domain: 'feishu', appId: 'cli_inter', appSecret: 'sec-1234' },
    })
    h.rt.state.im.connections[conn.id].paired.push({ id: 'u1', name: 'Alice', at: 1 })
    await h.rt.save()

    const dshChat = { key: 'lark:cli_inter|dm_i', bot: 'lark:cli_inter', ref: { id: 'dm_i', type: 'direct' }, source: `dk-dsh-bots:${conn.id}` }

    await h.dsh.dispatchMessage({
      bot: mountedBot,
      source: h.dsh.sources.get(`dk-dsh-bots:${conn.id}`),
      message: {
        key: 'lark:cli_inter|m_i1',
        seq: 1,
        chat: dshChat,
        sender: { id: 'u1', name: 'Alice', self: false },
        content: { type: 'message', attrs: {}, children: [{ type: 'text', attrs: { content: 'start' }, children: [] }] },
        text: 'start',
        mentions: { self: true, all: false, users: [] },
        addressed: true,
        time: Date.now(),
        via: 'platform',
      },
    })
    const reqId = h.prompts[0].requestId
    h.emitSessionEvent('a', 'turn/start', { turn: 1 })
    h.emitSessionEvent('a', 'user/message', { source: { kind: 'user', rpcId: reqId }, content: [{ type: 'text', text: 'start' }] })

    // 1. Single-select question answered via im/button (plus duplicate callback deduplication).
    h.rt.state.questions = {
      a: {
        id: 'q1',
        question: 'Pick color?',
        multiSelect: false,
        options: [{ label: 'Red' }, { label: 'Blue' }],
      },
    }
    await h.rt.save()
    await h.rt.imWhenIdle()
    assert.ok(h.dsh.sends.at(-1).content.some(el => el.type === 'button-group'))

    const toasts = []
    h.dsh.emitInteraction('im/button', {
      id: 'q:q1:1',
      data: 'q:q1:1',
      chat: dshChat,
      user: { id: 'u1', name: 'Alice' },
      bot: mountedBot,
      time: Date.now(),
      raw: { id: 'act-q1', respond: (r) => { toasts.push(r) } },
    })
    // Redeliver identical action id -> must deduplicate cleanly.
    h.dsh.emitInteraction('im/button', {
      id: 'q:q1:1',
      data: 'q:q1:1',
      chat: dshChat,
      user: { id: 'u1', name: 'Alice' },
      bot: mountedBot,
      time: Date.now(),
      raw: { id: 'act-q1' },
    })
    await h.rt.imWhenIdle()
    assert.equal(h.answeredQuestions.length, 1)
    assert.deepEqual(h.answeredQuestions[0].values, { selected: ['Blue'] })
    assert.ok(toasts.length >= 1)

    // 2. Multi-select question answered via im/check toggles + qs submit button!
    h.rt.state.questions = {
      a: {
        id: 'q2',
        question: 'Pick toppings?',
        multiSelect: true,
        options: [{ label: 'Cheese' }, { label: 'Olives' }, { label: 'Basil' }],
      },
    }
    await h.rt.save()
    await h.rt.imWhenIdle()
    const q2Sent = h.dsh.sends.at(-1).content
    assert.ok(q2Sent.some(el => el.type === 'select' && el.attrs.multiple === true))
    assert.ok(q2Sent.some(el => el.type === 'input' && el.attrs.type === 'checkbox'))

    h.dsh.emitInteraction('im/check', {
      id: 'qc:q2:0',
      checked: true,
      chat: dshChat,
      user: { id: 'u1', name: 'Alice' },
      bot: mountedBot,
      time: Date.now(),
      raw: { id: 'chk-q2-0' },
    })
    h.dsh.emitInteraction('im/check', {
      id: 'qc:q2:2',
      checked: true,
      chat: dshChat,
      user: { id: 'u1', name: 'Alice' },
      bot: mountedBot,
      time: Date.now(),
      raw: { id: 'chk-q2-2' },
    })
    h.dsh.emitInteraction('im/button', {
      id: 'qs:q2',
      data: 'qs:q2',
      chat: dshChat,
      user: { id: 'u1', name: 'Alice' },
      bot: mountedBot,
      time: Date.now(),
      raw: { id: 'btn-qs-q2' },
    })
    await h.rt.imWhenIdle()
    assert.equal(h.answeredQuestions.length, 2)
    assert.deepEqual(h.answeredQuestions[1].values, { selected: ['Cheese', 'Basil'] })

    // 3. View with select (im/select) + toggle checkbox (im/check) + submit (im/button).
    h.rt.state.views = {
      a: {
        id: 'v1',
        title: 'Deploy Settings',
        view: {
          type: 'stack',
          children: [
            {
              type: 'choice',
              id: 'env',
              label: 'Environment',
              multi: false,
              options: [{ label: 'staging', value: 'staging' }, { label: 'prod', value: 'prod' }],
            },
            {
              type: 'toggle',
              id: 'dryRun',
              label: 'Dry run',
              value: false,
            },
            {
              type: 'submit',
              id: 'deploy',
              label: 'Deploy',
            },
          ],
        },
      },
    }
    await h.rt.save()
    await h.rt.imWhenIdle()

    h.dsh.emitInteraction('im/select', {
      id: 'vf:v1:env',
      values: ['prod'],
      chat: dshChat,
      user: { id: 'u1', name: 'Alice' },
      bot: mountedBot,
      time: Date.now(),
      raw: { id: 'sel-v1-env' },
    })
    h.dsh.emitInteraction('im/check', {
      id: 'vc:v1:dryRun',
      checked: true,
      chat: dshChat,
      user: { id: 'u1', name: 'Alice' },
      bot: mountedBot,
      time: Date.now(),
      raw: { id: 'chk-v1-dry' },
    })
    h.dsh.emitInteraction('im/button', {
      id: 'v:v1:submit:deploy',
      data: 'v:v1:submit:deploy',
      chat: dshChat,
      user: { id: 'u1', name: 'Alice' },
      bot: mountedBot,
      time: Date.now(),
      raw: { id: 'btn-v1-submit' },
    })
    await h.rt.imWhenIdle()

    assert.equal(h.answeredViews.length, 1)
    assert.deepEqual(h.answeredViews[0], {
      sessionId: 'a',
      viewId: 'v1',
      action: 'deploy',
      values: { inputs: { env: 'prod', dryRun: true } },
      requestId: h.answeredViews[0].requestId,
    })

    // 4. Quick choice view answered directly by im/select + normal approval answered by im/button.
    h.rt.state.views = {
      a: {
        id: 'v2',
        title: 'Confirm step',
        view: { type: 'confirm', id: 'c1', confirmLabel: 'Yes', cancelLabel: 'No' },
      },
    }
    await h.rt.save()
    await h.rt.imWhenIdle()
    h.dsh.emitInteraction('im/select', {
      id: 'v:v2',
      values: ['Yes'],
      chat: dshChat,
      user: { id: 'u1', name: 'Alice' },
      bot: mountedBot,
      time: Date.now(),
      raw: { id: 'sel-v2' },
    })
    await h.rt.imWhenIdle()
    assert.equal(h.answeredViews.length, 2)
    assert.deepEqual(h.answeredViews[1].values, { confirmed: true })

    h.approvalsList.push({ id: 'apr-std-1', botId: 'a', tool: 'bash', reason: 'run tests' })
    await h.rt.save()
    await h.rt.imWhenIdle()
    h.dsh.emitInteraction('im/button', {
      id: 'a:apr-std-1:allow',
      data: 'a:apr-std-1:allow',
      chat: dshChat,
      user: { id: 'u1', name: 'Alice' },
      bot: mountedBot,
      time: Date.now(),
      raw: { id: 'btn-apr-1' },
    })
    await h.rt.imWhenIdle()
    assert.deepEqual(h.answeredApprovals, [{ id: 'apr-std-1', decision: 'allow' }])
  } finally {
    await h.cleanup()
  }
})

test('NON-NEGOTIABLE invariants: dsh-im sessions never called, all 8 im_* tools hard-blacklisted, 6 platforms stay behind platforms boundary', async () => {
  // 1. All 8 native im_* tools are hard-blacklisted across every Bot profile.
  assert.equal(DSH_IM_TOOLS.length, 8)
  for (const name of DSH_IM_TOOLS) {
    assert.equal(HARD_CONFLICT_TOOLS.has(name), true, `${name} must remain in HARD_CONFLICT_TOOLS`)
  }
  const h = await setupHarness()
  try {
    for (const sid of ['a', 'v', 'r1-s1']) {
      const held = { isolated: true, added: new Set(DSH_IM_TOOLS) }
      for (const toolName of DSH_IM_TOOLS) {
        const verdict = evaluateTool(h.rt, sid, toolName, { held, requireScoped: true, inheritStandardDshTools: true })
        assert.equal(verdict.allow, false, `${toolName} must remain blocked for session ${sid}`)
      }
    }
    assert.equal(h.dsh.sessionCalls.length, 0)
  } finally {
    await h.cleanup()
  }

  // 2. dsh-im-bridge must never import legacy platform adapters directly or call ctx.im.sessions.
  const bridgeSrc = readFileSync(new URL('../src/host/im/dsh-im-bridge.js', import.meta.url), 'utf8')
  const bridgeCodeOnly = bridgeSrc.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
  assert.equal(/\bfrom\s+['"][^'"]*platforms\//.test(bridgeCodeOnly), false, 'dsh-im-bridge.js must not import ./platforms/* directly')
  assert.equal(/\.sessions\b/.test(bridgeCodeOnly), false, 'dsh-im-bridge.js must never call ctx.im.sessions.*')

  // 3. Pure helpers strip `options.session` and derive expected Satori IDs + elements.
  assert.deepEqual(withoutSessionOption({ session: 's1', operationId: 'op1', thread: 'th1', referrer: { a: 1 } }), {
    operationId: 'op1',
    thread: 'th1',
    referrer: { a: 1 },
  })
  assert.equal(Object.hasOwn(withoutSessionOption({ session: 's1' }), 'session'), false)
  assert.deepEqual(resolveSatoriBotIds({ platform: 'feishu', settings: { appId: 'cli_1' } }), ['lark:cli_1', 'feishu:cli_1'])
  assert.deepEqual(resolveSatoriBotIds({ platform: 'qq', settings: { appId: '102106' } }), ['qq:102106'])

  const card = buildCardElements({ body: 'hi', buttons: [{ id: 'b1', data: 'q:1:0', label: 'Ok' }], useMarkdown: true })
  assert.equal(card[0].type, 'markdown')
  assert.equal(card[1].type, 'button-group')
})
