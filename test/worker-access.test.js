import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { workerRoutes, privateWorkerTool } from '../src/host/workers.js'
import { createRtBackend } from '../src/host/bots-service.js'

const snapshot = id => ({ items: [{ id: `item-${id}` }], workers: [], runs: [] })

const mainTeam = () => ({
  version: 1,
  bots: { a: { id: 'a', name: 'Owner', sessionId: 'a', createdAt: 1 } },
  rooms: {},
  mainBotIds: ['a'],
})

// Minimal DSH host surface for create/update Bot: the plugin context reports as
// active and sessionController can create and resolve Agents (as create-bot.test.js).
function botHost(preset = 'workspace-write') {
  let sessionCount = 0
  const agents = new Map()
  const ctx = fakeContext({
    services: {
      permissionPresets: {
        catalog: () => ({ options: [], defaultPreset: preset }),
        resolve: name => ({ sandbox: name, approval: 'ask' }),
        current: () => preset,
        set: () => {},
      },
    },
  })
  ctx.fiber = { uid: 1 }
  Object.assign(ctx, {
    llm: {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async () => ({}),
    },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async () => { throw new Error('workspace creation is not expected') },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++sessionCount}` }),
      resolveAgent: async sessionId => {
        let agent = agents.get(sessionId)
        if (!agent) {
          agent = {
            model: { current: () => undefined, select: () => {} },
            session: { id: sessionId },
            inbox: { nextStep: [], nextTurn: [] },
            followup: () => {},
            inject: () => {},
          }
          agents.set(sessionId, agent)
        }
        return { agent }
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  return ctx
}

// Request helper for the exact Fetch route. DSH admits trusted Origin + Owner
// before dispatching the callback, so a callback invocation is already an
// authenticated Owner request. Worker endpoints are the only ones that also need
// the Host-verified local desktop marker simulated by `desktopVerified`.
function fetchCall(route, endpoint, payload, { headers = {}, desktopVerified = false, url = 'http://dsh.internal/api/bot' } = {}) {
  const req = new Request(url, {
    method: 'POST',
    headers: {
      host: '127.0.0.1:7000',
      ...(desktopVerified ? { 'x-desktop-verified': 'yes' } : {}),
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({ endpoint, payload }),
  })
  return route.fetch(req)
}

test('Worker HTTP routes require local desktop proof; owner routes enter as authenticated Owner', async t => {
  const home = mkdtempSync(join(tmpdir(), 'worker-channel-'))
  const ctx = botHost()
  ctx.connection.verifyLocalDesktop = request => request.headers.get('x-desktop-verified') === 'yes'
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  writeFileSync(join(home, 'state.json'), JSON.stringify(mainTeam()))
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = options => { route = options; return register(options) }
  const rt = createRuntime(ctx, { home, memory: false })
  await rt.load()
  const callFetch = (endpoint, payload, options) => fetchCall(route, endpoint, payload, options)

  for (const endpoint of ['workerCommand', 'workerSnapshot']) {
    const payload = { botId: 'a', action: 'limit', limit: 2 }
    // Missing marker
    assert.equal((await callFetch(endpoint, payload)).status, 403)
    // Synthetic non-loopback same-origin (A1 regression)
    assert.equal((await callFetch(endpoint, payload, { headers: { host: 'evil.example', origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' } })).status, 403)
    // Cookie format alone must NEVER establish local trust
    const cookieHeaders = { host: '127.0.0.1:7000', cookie: `dsh-desktop-session=${'a'.repeat(43)}` }
    assert.equal((await callFetch(endpoint, payload, { headers: cookieHeaders })).status, 403)
    // Even with a verified marker, proxy headers, cross-site metadata, or non-loopback origins are rejected
    for (const badHeader of [
      { 'x-forwarded-for': '203.0.113.10' },
      { forwarded: 'for=203.0.113.10' },
      { 'x-forwarded-host': 'evil.example' },
      { 'x-forwarded-proto': 'https' },
      { 'x-real-ip': '203.0.113.10' },
      { via: '1.1 proxy' },
      { host: 'example.org' },
      { origin: 'https://other.test' },
      { origin: 'null' },
      { 'sec-fetch-site': 'cross-site' },
    ]) {
      assert.equal((await callFetch(endpoint, payload, { headers: badHeader, desktopVerified: true })).status, 403, `${endpoint} rejected ${JSON.stringify(badHeader)}`)
    }
    // Verified local desktop loopback request passes
    const okRes = await callFetch(endpoint, payload, { headers: { origin: 'http://127.0.0.1:7000', 'sec-fetch-site': 'same-origin' }, desktopVerified: true })
    assert.equal(okRes.status, 200)
    const body = await okRes.json()
    assert.equal(body.value?.limit, 2, JSON.stringify(body.error))
  }

  // Edge management stays Owner-only on the exact Fetch route after DSH admits the Owner.
  for (const endpoint of ['edge-admin-status', 'edge-admin-token-create']) {
    const res = await callFetch(endpoint, {})
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true, JSON.stringify(body.error))
    assert.deepEqual(body.value, { available: false, reason: 'edge-gateway-unavailable' })
  }

  // create-bot and update-bot carrying externalAccess stay on the authenticated Owner route
  const createdRes = await callFetch('create-bot', { name: 'Ext', externalAccess: true })
  assert.equal(createdRes.status, 200)
  const created = await createdRes.json()
  assert.equal(created.ok, true, JSON.stringify(created.error))
  assert.equal(created.value.externalAccess, true)
  const backend = createRtBackend(rt)
  assert.equal((await backend.getBot(created.value.id)).externalAccess, true)
  const toggledOff = await (await callFetch('update-bot', { id: created.value.id, externalAccess: false })).json()
  assert.equal(toggledOff.ok, true, JSON.stringify(toggledOff.error))
  assert.equal(rt.botOf(created.value.id)?.externalAccess, false)
  assert.equal((await backend.getBot(created.value.id)).externalAccess, false)
  await assert.rejects(() => backend.ensureExternalThread({ botId: created.value.id, callerId: 'customer' }), { status: 403, code: 'bot/refused' })
  // Main Bot cannot be opened to external access
  const mainAttempt = await callFetch('update-bot', { id: 'a', externalAccess: true })
  assert.equal(mainAttempt.status, 200)
  const mainBody = await mainAttempt.json()
  assert.equal(mainBody.ok, false)
  assert.match(mainBody.error?.message ?? '', /Main Bot/i)
})

test('rt.channelCall refuses management and external switches even with localDesktop: true, and keeps Worker local-desktop only', async t => {
  const home = mkdtempSync(join(tmpdir(), 'worker-channel-call-'))
  const ctx = botHost()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    bots: {
      a: { id: 'a', name: 'Owner', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Worker', sessionId: 'b', createdAt: 2, externalAccess: true },
    },
    rooms: {},
    mainBotIds: ['a'],
  }))
  const rt = createRuntime(ctx, { home, memory: false })
  await rt.load()
  const metas = [undefined, false, {}, true, { remote: true, localDesktop: true }, { localDesktop: true }, { requestOrigin: 'http://dsh.internal', localDesktop: true }]

  // Management routes refuse every direct call, even with a forged localDesktop marker.
  for (const [endpoint, payload] of [
    ['edge-admin-status', {}],
    ['edge-admin-token-create', {}],
    ['edge-admin-grants-list', {}],
    ['create-bot', { name: 'Sneaky', externalAccess: true }],
    ['update-bot', { id: 'b', externalAccess: false }],
    ['update-bot', { id: 'a', externalAccess: true }],
  ]) {
    for (const meta of metas) {
      const res = await rt.channelCall(endpoint, payload, undefined, meta)
      assert.equal(res.ok, false, `${endpoint} ${JSON.stringify(payload)} meta=${JSON.stringify(meta)}`)
      assert.equal(res.error?.code, 'bot/refused')
      if (endpoint.startsWith('edge-admin-')) assert.equal(res.error?.details?.status ?? res.error?.status, 403)
    }
  }
  assert.equal(rt.botOf('b')?.externalAccess, true, 'a refused switch must not change the Bot')

  // Without an externalAccess switch, ordinary editing and Main remain available.
  const edited = await rt.channelCall('update-bot', { id: 'b', name: 'Worker renamed' })
  assert.equal(edited.ok, true, JSON.stringify(edited.error))
  assert.equal(rt.botOf('b')?.name, 'Worker renamed')
  assert.equal(rt.botOf('b')?.externalAccess, true, 'ordinary editing leaves the switch untouched')
  const created = await rt.channelCall('create-bot', { name: 'Plain' })
  assert.equal(created.ok, true, JSON.stringify(created.error))
  assert.equal(rt.botOf(created.value.id)?.externalAccess ?? false, false)
  const main = await rt.channelCall('update-bot', { id: 'a', name: 'Owner renamed' })
  assert.equal(main.ok, true, JSON.stringify(main.error))
  assert.equal(rt.botOf('a')?.name, 'Owner renamed')

  // Worker is not management: direct calls still require the local-desktop marker.
  // rt.channelCall accepts localDesktop/requestOrigin as the internal Worker shape,
  // but refuses remote:true and any non-loopback origin; unmarked calls are refused by the route handler.
  const body = { botId: 'a', action: 'limit', limit: 2 }
  for (const meta of [undefined, false, {}, true, { requestOrigin: 'http://dsh.internal' }, { remote: true, localDesktop: true }, { requestOrigin: 'https://evil.example', localDesktop: true }]) {
    for (const endpoint of ['workerSnapshot', 'workerCommand']) {
      const res = await rt.channelCall(endpoint, body, undefined, meta)
      assert.equal(res.ok, false, `${endpoint} meta=${JSON.stringify(meta)}`)
      assert.equal(res.error?.code, 'bot/refused')
    }
  }
  for (const meta of [{ localDesktop: true }, { requestOrigin: 'http://dsh.internal', localDesktop: true }]) {
    const res = await rt.channelCall('workerSnapshot', body, undefined, meta)
    assert.equal(res.ok, true, JSON.stringify(res.error))
  }
})

test('HTTP local-desktop routes accept only isolated verified dsh-desktop-session owner cookie via connection.authentication', async t => {
  const home = mkdtempSync(join(tmpdir(), 'worker-desktop-auth-'))
  const ctx = botHost()
  const realSecret = 'S'.repeat(43)
  const forgedSecret = 'F'.repeat(43)
  const validRemote = 'R'.repeat(43)
  let nextPrincipalKind = 'owner'
  ctx.connection.authentication = {
    authenticate(request) {
      const rawCookie = request?.headers?.cookie ?? ''
      let desktopVal
      let remoteVal
      for (const part of String(rawCookie).split(';')) {
        const eq = part.indexOf('=')
        if (eq < 0) continue
        const key = part.slice(0, eq).trim()
        const val = part.slice(eq + 1).trim()
        if (key === 'dsh-desktop-session') {
          if (desktopVal !== undefined) return { rejection: 401 }
          desktopVal = val
        } else if (key === 'dsh-session') {
          remoteVal = val
        }
      }
      if (desktopVal === realSecret || remoteVal === validRemote) {
        return { peer: { principal: { kind: nextPrincipalKind } } }
      }
      return { rejection: 401 }
    },
  }
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    bots: {
      a: { id: 'a', name: 'Owner', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Worker', sessionId: 'b', createdAt: 2 },
    },
    rooms: {},
    mainBotIds: ['a'],
  }))
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = options => { route = options; return register(options) }
  const rt = createRuntime(ctx, { home, memory: false })
  await rt.load()
  const callFetch = (endpoint, payload, options) => fetchCall(route, endpoint, payload, { desktopVerified: true, ...options })

  // Real desktop session cookie succeeds across Worker and Owner routes
  const goodCookie = `dsh-desktop-session=${realSecret}`
  assert.equal((await callFetch('workerSnapshot', { botId: 'a' }, { headers: { cookie: goodCookie } })).status, 200)
  const createdRes = await callFetch('create-bot', { name: 'ExtDesk', externalAccess: true }, { headers: { cookie: goodCookie }, desktopVerified: false })
  assert.equal(createdRes.status, 200)
  const createdBody = await createdRes.json()
  assert.equal(createdBody.ok, true, JSON.stringify(createdBody.error))
  assert.equal(createdBody.value.externalAccess, true)
  const mainAttempt = await callFetch('update-bot', { id: 'a', externalAccess: true }, { headers: { cookie: goodCookie }, desktopVerified: false })
  assert.equal(mainAttempt.status, 200)
  const mainBody = await mainAttempt.json()
  assert.equal(mainBody.ok, false)
  assert.match(mainBody.error?.message ?? '', /Main Bot/i)
  const updatedRes = await callFetch('update-bot', { id: 'b', externalAccess: false }, { headers: { cookie: goodCookie }, desktopVerified: false })
  assert.equal(updatedRes.status, 200)
  assert.equal((await updatedRes.json()).ok, true)

  // Forged 43-char desktop cookie, remote cookie alone, remote + forged desktop, and duplicate desktop cookies all fail on Worker
  for (const cookie of [
    `dsh-desktop-session=${forgedSecret}`,
    `dsh-session=${validRemote}`,
    `dsh-session=${validRemote}; dsh-desktop-session=${forgedSecret}`,
    `dsh-desktop-session=${realSecret}; dsh-desktop-session=${realSecret}`,
    `dsh-desktop-session=${realSecret}; dsh-desktop-session=${forgedSecret}`,
  ]) {
    assert.equal((await callFetch('workerSnapshot', { botId: 'a' }, { headers: { cookie } })).status, 403, `rejected cookie: ${cookie}`)
  }

  // Proxy headers, cross-site metadata, and non-loopback host/origin fail on Worker even with real desktop cookie
  for (const badHeader of [
    { 'x-forwarded-for': '203.0.113.10' },
    { forwarded: 'for=203.0.113.10' },
    { via: '1.1 proxy' },
    { 'sec-fetch-site': 'cross-site' },
    { host: 'example.org' },
    { origin: 'https://other.test' },
  ]) {
    assert.equal((await callFetch('workerSnapshot', { botId: 'a' }, { headers: { cookie: goodCookie, ...badHeader } })).status, 403, `rejected header: ${JSON.stringify(badHeader)}`)
  }

  // Non-owner peer is rejected on Worker even with valid desktop session cookie
  nextPrincipalKind = 'guest'
  assert.equal((await callFetch('workerCommand', { botId: 'a', action: 'limit', limit: 2 }, { headers: { cookie: goodCookie } })).status, 403)
})

test('HTTP local-desktop routes use ctx.get("connection.authentication") safely when Cordis throws on uninjected nested property', async t => {
  const home = mkdtempSync(join(tmpdir(), 'worker-cordis-auth-'))
  const ctx = fakeContext()
  const realSecret = 'C'.repeat(43)
  const forgedSecret = 'X'.repeat(43)
  const authSvc = {
    authenticate(request) {
      const cookie = String(request?.headers?.cookie ?? '')
      if (cookie === `dsh-desktop-session=${realSecret}`) {
        return { peer: { principal: { kind: 'owner' } } }
      }
      return { rejection: 401 }
    },
  }
  const prevGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'connection.authentication' ? authSvc : prevGet?.(name))
  Object.defineProperty(ctx.connection, 'authentication', {
    configurable: true,
    get() {
      throw new Error('cannot get property "connection.authentication" without inject')
    },
  })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  writeFileSync(join(home, 'state.json'), JSON.stringify(mainTeam()))
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = options => { route = options; return register(options) }
  const rt = createRuntime(ctx, { home, memory: false })
  await rt.load()
  const callFetch = (endpoint, payload, options) => fetchCall(route, endpoint, payload, { desktopVerified: true, ...options })

  // Unprivileged state call succeeds without throwing HTTP 400
  assert.equal((await callFetch('state', {})).status, 200)
  // Valid desktop cookie passes guarded Worker route
  assert.equal((await callFetch('workerSnapshot', { botId: 'a' }, { headers: { cookie: `dsh-desktop-session=${realSecret}` } })).status, 200)
  // Missing or forged cookie returns 403 on Worker (never throws)
  assert.equal((await callFetch('workerSnapshot', { botId: 'a' }, {})).status, 403)
  assert.equal((await callFetch('workerSnapshot', { botId: 'a' }, { headers: { cookie: `dsh-desktop-session=${forgedSecret}` } })).status, 403)
})

test('worker channel rejects remote, missing localDesktop marker, and non-loopback commands before opening the store', async () => {
  const writes = []
  const routes = workerRoutes({ snapshot, command: async id => writes.push(id) })
  const body = { botId: 'a', action: 'stop', workerId: 'w1' }
  const meta = { requestOrigin: 'http://dsh.internal', localDesktop: true }
  for (const request of [
    { body },
    { body, remote: true, meta },
    { body, meta: { requestOrigin: 'http://dsh.internal' } },
    { body, meta: { requestOrigin: 'https://evil.example', localDesktop: true } },
  ]) {
    assert.throws(() => routes.workerSnapshot.handler(request), { code: 'bot/refused' })
    await assert.rejects(routes.workerCommand.handler(request), { code: 'bot/refused' })
  }
  assert.deepEqual(writes, [])
  assert.deepEqual(await routes.workerCommand.handler({ body, meta }), snapshot('a'))
  assert.deepEqual(writes, ['a'])
})

test('Home tool derives owner from the live session, never from a Bot parameter or Main status', async () => {
  const rt = {
    load: async () => {}, selfOf: id => id === 'other' ? 'b' : 'a', chatOf: id => id === 'a' ? 'home' : 'other',
    isBotSession: id => id !== 'former', isMain: () => true,
  }
  const writes = []
  const tool = privateWorkerTool(rt, { snapshot, command: async id => { writes.push(id); return {} } })
  const exec = id => ({ agent: { id, session: { id } } })
  for (const sid of ['group', 'former', 'session-dk-worker-123']) {
    await assert.rejects(tool.execute({ action: 'list' }, exec(sid)), { code: 'bot/refused' })
  }
  const listed = JSON.parse(await tool.execute({ action: 'list', botId: 'b' }, exec('home')))
  assert.deepEqual(listed.items, snapshot('a').items)
  await tool.execute({ action: 'stop', botId: 'b', workerId: 'w' }, exec('home'))
  assert.deepEqual(writes, ['a'])
  for (const action of ['delete', 'approveMemory', 'limit']) {
    await assert.rejects(tool.execute({ action }, exec('home')), { code: 'INVALID_ARGS' })
  }
})
