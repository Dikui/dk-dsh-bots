import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import * as typertProtocol from '@deepseek-ai/dsh-typert-protocol'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { createRuntime } from '../index.js'
import * as pluginEntry from '../plugin.js'
import { API_VERSION, CAPABILITIES } from '../src/host/mobile.js'
import { feedEvents, plain } from '../src/host/remote.js'
import { fakeContext } from './fake-ctx.js'

const tick = () => new Promise(resolve => setTimeout(resolve, 20))

async function startGatewayHost(ctx) {
  await ctx.plugin(TypertRegistry)
  // DSH >= 0.2.1-alpha.3 separates remoteAccess into its own Service; 0.2.0-rc.2 does not have it.
  if (TypertGatewayService.inject?.includes('remoteAccess')) {
    const { RemoteAccessService } = await import('@deepseek-ai/dsh-api-remote-access')
    await ctx.plugin(RemoteAccessService)
  }
  await ctx.plugin(TypertGatewayService)
}

function startHost(extraCtx = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-remote-'))
  const ctx = fakeContext()
  const routes = {}
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    routes[options.path] = options
    return register(options)
  }
  const workspaces = new Map()
  let sessions = 0
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-v4-flash' }],
      resolveModelInfo: async () => ({}),
    },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async () => undefined,
      create: async (path) => {
        const workspace = { id: `w${workspaces.size + 1}`, path }
        workspaces.set(workspace.id, workspace)
        return workspace
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessions}` }),
      resolveAgent: async sessionId => ({ agent: { session: { id: sessionId, seq: 1 }, followup() {} } }),
      selectModel: async () => {},
      prompt: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
    ...extraCtx,
  })
  const rt = createRuntime(ctx, { home })
  const call = async (endpoint, payload) => {
    const response = await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, rt, call, routes, stop }
}

function ownerPeer(signal = new AbortController().signal) {
  return {
    id: 'peer-owner-1',
    signal,
    principal: { kind: 'owner' },
    interactions: 'answer',
  }
}

test('hello omits rpc capability and endpoints without a Typert Gateway', async (t) => {
  const { call, stop } = startHost()
  t.after(stop)
  const reply = await call('hello', { api: [1], client: 'dsh-go', platform: 'android' })
  assert.equal(reply.ok, true)
  assert.equal(reply.value.api, API_VERSION)
  assert.deepEqual(reply.value.capabilities, CAPABILITIES)
  assert.equal(reply.value.capabilities.includes('rpc'), false)
  assert.equal(reply.value.rpc, undefined)
})

test('plain normalizes non-JSON values without re-encoding strings or polluting prototypes', () => {
  assert.equal(plain(undefined), null)
  assert.equal(plain(() => {}), null)
  assert.equal(plain(Symbol('skip')), null)

  const big = 'A'.repeat(256 * 1024)
  const nullProto = Object.assign(Object.create(null), { keep: 1, drop: undefined })
  const withProtoKey = JSON.parse('{"__proto__":{"admin":true},"ok":1}')
  const normalized = plain({
    mime: 'image/png',
    data: big,
    dropped: undefined,
    fn: () => {},
    sym: Symbol('s'),
    nums: [1, undefined, () => {}, Symbol('i'), -0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
    at: new Date('2026-11-13T00:00:00.000Z'),
    custom: { toJSON: () => ({ ok: true, omit: undefined }) },
    nullProto,
    withProtoKey,
  })

  assert.equal(normalized.data, big)
  assert.equal('dropped' in normalized, false)
  assert.equal('fn' in normalized, false)
  assert.equal('sym' in normalized, false)
  assert.deepEqual(normalized.nums, [1, null, null, null, 0, null, null, null])
  assert.equal(Object.is(normalized.nums[4], -0), false)
  assert.equal(normalized.at, '2026-11-13T00:00:00.000Z')
  assert.deepEqual(normalized.custom, { ok: true })
  assert.equal(Object.getPrototypeOf(normalized.nullProto), Object.prototype)
  assert.deepEqual(normalized.nullProto, { keep: 1 })
  assert.equal(({}).admin, undefined)
  assert.deepEqual(Object.getOwnPropertyDescriptor(normalized.withProtoKey, '__proto__')?.value, { admin: true })

  if (typeof typertProtocol.isRemoteJsonValue === 'function') {
    assert.equal(typertProtocol.isRemoteJsonValue(normalized), true)
  }

  const cycle = { a: 1 }
  cycle.self = cycle
  assert.throws(() => plain(cycle), TypeError)
})

test('feedEvents strips undefined, preserves order, and cleans up on abort or stopSignal', async () => {
  let active = true
  let push
  const subscribe = (listener) => {
    push = listener
    listener('hello', { revision: 3, optional: undefined })
    return () => { active = false }
  }
  const controller = new AbortController()
  const stopControl = new AbortController()
  const stream = feedEvents(subscribe, controller.signal, stopControl.signal)

  const first = await stream.next()
  assert.equal(first.done, false)
  assert.deepEqual(first.value, { event: 'hello', data: { revision: 3 } })
  assert.equal('optional' in first.value.data, false)
  assert.equal(active, true)

  push('revision', { revision: 4 })
  const second = await stream.next()
  assert.deepEqual(second.value, { event: 'revision', data: { revision: 4 } })

  const pending = stream.next()
  stopControl.abort()
  const ended = await pending
  assert.equal(ended.done, true)
  assert.equal(active, false)
})

test('feedEvents drops stale backlog and unsubscribes immediately on overflow', async () => {
  let unsubscribed = false
  const subscribe = (listener) => {
    for (let i = 0; i < 600; i += 1) listener('tick', { i })
    return () => { unsubscribed = true }
  }
  const received = []
  for await (const item of feedEvents(subscribe, new AbortController().signal)) received.push(item)
  assert.equal(received.length, 0)
  assert.equal(unsubscribed, true)

  // Mid-stream overflow while consumer is paused after reading `hello`:
  let liveUnsubscribed = false
  let push
  const liveStream = feedEvents((listener) => {
    push = listener
    listener('hello', { revision: 1 })
    return () => { liveUnsubscribed = true }
  }, new AbortController().signal)
  const first = await liveStream.next()
  assert.equal(first.done, false)
  assert.equal(first.value.event, 'hello')

  for (let i = 0; i < 512; i += 1) push('stream', { text: String(i) })
  assert.equal(liveUnsubscribed, false)
  push('stream', { text: 'overflow' })
  assert.equal(liveUnsubscribed, true)

  const afterOverflow = await liveStream.next()
  assert.equal(afterOverflow.done, true)
})

test('feedEvents streams past the ring capacity when consumer keeps pace with pending items', async () => {
  let push
  let unsubscribed = false
  const subscribe = (listener) => {
    push = listener
    listener('hello', { i: 0 })
    listener('tick', { i: 1 })
    return () => { unsubscribed = true }
  }
  const controller = new AbortController()
  const stream = feedEvents(subscribe, controller.signal)
  const seen = []
  for (let i = 0; i < 1500; i += 1) {
    const next = await stream.next()
    assert.equal(next.done, false)
    seen.push(next.value.data.i)
    if (i + 2 < 1500) push('tick', { i: i + 2 })
  }
  assert.equal(seen.length, 1500)
  assert.equal(seen[0], 0)
  assert.equal(seen[1499], 1499)
  controller.abort()
  const ended = await stream.next()
  assert.equal(ended.done, true)
  assert.equal(unsubscribed, true)
})

test('plugin entry tracks late TypertGatewayService mount and disposal in hello', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-remote-entry-'))
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(home, 'dsh')
  const root = new Context()
  t.after(async () => {
    try {
      await root.fiber.dispose()
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    }
  })

  const fake = fakeContext()
  const routes = {}
  const register = fake.connection.fetch.register
  fake.connection.fetch.register = (options) => {
    routes[options.path] = options
    return register(options)
  }
  root.provide('events', fake.events)
  root.provide('tools', fake.tools)
  root.provide('systemPrompt', fake.systemPrompt)
  root.provide('connection', fake.connection)
  root.provide('llm', { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) })
  root.provide('workspaceRegistry', { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1', path: home }), archiveSession: async () => {} })
  root.provide('sessionController', { create: async () => ({ sessionId: 's1' }), resolveAgent: async id => ({ agent: { session: { id, seq: 1 }, followup() {} } }), selectModel: async () => {}, prompt: async () => {}, page: async () => ({ records: [], hasMore: false }) })
  root.provide('sessionTitle', { rename: async () => {} })
  root.provide('sessions', { flush: async () => {} })
  await root.plugin(pluginEntry, { home })
  for (let i = 0; i < 20 && !routes['/api/bot']; i += 1) await tick()

  const callHttp = async (endpoint, payload) => {
    const response = await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }

  // Before typertGateway exists, HTTP hello omits `rpc`.
  const before = await callHttp('hello', { api: [1] })
  assert.equal(before.value.capabilities.includes('rpc'), false)
  assert.equal(before.value.rpc, undefined)

  // Late mount of typertGateway registers dsBot Remote methods and turns `rpc` on.
  const gwFork = await root.plugin(startGatewayHost)
  for (let i = 0; i < 20 && !root.typertGateway?.claimsEndpoint('dsBot/call'); i += 1) await tick()

  assert.equal(root.typertGateway.claimsEndpoint('dsBot/call'), true)
  assert.equal(root.typertGateway.claimsEndpoint('dsBot/feed'), true)

  const afterHttp = await callHttp('hello', { api: [1] })
  assert.equal(afterHttp.value.capabilities.includes('rpc'), true)
  assert.deepEqual(afterHttp.value.rpc, { call: 'dsBot/call', feed: 'dsBot/feed' })

  const reply = await root.typertGateway.dispatchRpc(
    'dsBot/call',
    { args: { endpoint: 'hello', payload: { api: [1] } } },
    new AbortController().signal,
    ownerPeer(),
  )
  assert.equal(reply.ok, true)
  assert.equal(reply.value.ok, true)
  assert.deepEqual(reply.value.value.rpc, { call: 'dsBot/call', feed: 'dsBot/feed' })

  // Disposing typertGateway ends an open `dsBot/feed` stream cleanly and turns `rpc` back off.
  const gwFeedControl = new AbortController()
  const gwStream = await root.typertGateway.openWireStream(
    'dsBot/feed',
    { args: {} },
    undefined,
    ownerPeer(),
    gwFeedControl.signal,
    gwFeedControl,
    undefined,
  )
  const gwIter = gwStream[Symbol.asyncIterator]()
  const gwPending = gwIter.next()
  await gwFork.dispose()
  const gwEnded = await gwPending
  assert.equal(gwEnded.done, true)
  await tick()
  const disposed = await callHttp('hello', { api: [1] })
  assert.equal(disposed.value.capabilities.includes('rpc'), false)
  assert.equal(disposed.value.rpc, undefined)
})

