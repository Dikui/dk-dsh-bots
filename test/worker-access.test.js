import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { workerRoutes, privateWorkerTool } from '../src/host/workers.js'

const snapshot = id => ({ items: [{ id: `item-${id}` }], workers: [], runs: [] })

test('HTTP local-desktop routes require verified DSH marker and reject spoofed same-origin, cookie, proxy, and remote requests', async t => {
  const home = mkdtempSync(join(tmpdir(), 'worker-channel-'))
  const ctx = fakeContext()
  const trustedRequests = new WeakSet()
  ctx.connection.verifyLocalDesktop = req => trustedRequests.has(req)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, bots: { a: { id: 'a', name: 'Owner', sessionId: 'a', createdAt: 1 } }, rooms: {}, mainBotIds: ['a'] }))
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = options => { route = options; return register(options) }
  const rt = createRuntime(ctx, { home, memory: false })
  await rt.load()
  const callFetch = (endpoint, payload, headers = {}, { trusted = false, url = 'http://dsh.internal/api/bot' } = {}) => {
    const req = new Request(url, {
      method: 'POST',
      headers: { host: '127.0.0.1:7000', 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ endpoint, payload }),
    })
    if (trusted) trustedRequests.add(req)
    return route.fetch(req)
  }

  for (const endpoint of ['workerCommand', 'workerSnapshot', 'edge-admin-status', 'edge-admin-token-create']) {
    const payload = endpoint.startsWith('worker') ? { botId: 'a', action: 'limit', limit: 2 } : {}
    // Missing marker
    assert.equal((await callFetch(endpoint, payload, {})).status, 403)
    // Synthetic non-loopback same-origin (A1 regression)
    assert.equal((await callFetch(endpoint, payload, { host: 'evil.example', origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' })).status, 403)
    // Cookie format alone must NEVER establish local trust
    const cookieHeaders = { host: '127.0.0.1:7000', cookie: `dsh-desktop-session=${'a'.repeat(43)}` }
    assert.equal((await callFetch(endpoint, payload, cookieHeaders)).status, 403)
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
      assert.equal((await callFetch(endpoint, payload, badHeader, { trusted: true })).status, 403, `${endpoint} rejected ${JSON.stringify(badHeader)}`)
    }
    // Handler double-check rejects missing localDesktop flag and remote:true
    assert.equal((await rt.channelCall(endpoint, payload, undefined, true)).ok, false)
    assert.equal((await rt.channelCall(endpoint, payload, undefined, { requestOrigin: 'http://dsh.internal' })).ok, false)

    // Verified local desktop loopback request passes
    const okRes = await callFetch(endpoint, payload, { origin: 'http://127.0.0.1:7000', 'sec-fetch-site': 'same-origin' }, { trusted: true })
    assert.equal(okRes.status, 200)
    const body = await okRes.json()
    if (endpoint.startsWith('worker')) {
      assert.equal(body.value?.limit, 2, JSON.stringify(body.error))
    } else {
      assert.deepEqual(body.value, { available: false, reason: 'edge-gateway-unavailable' })
    }
  }

  // create-bot and update-bot carrying externalAccess enforce the exact same guard
  assert.equal((await callFetch('create-bot', { name: 'Ext', externalAccess: true }, { host: 'evil.example', origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' })).status, 403)
  assert.equal((await callFetch('update-bot', { id: 'a', externalAccess: false }, { host: '127.0.0.1:7000', cookie: `dsh-desktop-session=${'a'.repeat(43)}` })).status, 403)
  assert.equal((await rt.channelCall('update-bot', { id: 'a', externalAccess: false }, undefined, { requestOrigin: 'http://dsh.internal' })).ok, false)
  // Valid verified local desktop call passes the transport guard (then hits Main Bot domain invariant)
  const mainAttempt = await callFetch('update-bot', { id: 'a', externalAccess: true }, { origin: 'http://127.0.0.1:7000' }, { trusted: true })
  assert.equal(mainAttempt.status, 200)
  const mainBody = await mainAttempt.json()
  assert.equal(mainBody.ok, false)
  assert.match(mainBody.error?.message ?? '', /Main Bot/i)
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
