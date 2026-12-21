import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { workerRoutes, privateWorkerTool } from '../src/host/workers.js'

const snapshot = id => ({ items: [{ id: `item-${id}` }], workers: [], runs: [] })
test('HTTP Worker routes require same-origin browser requests and cannot be relayed by a remote client', async t => {
  const home = mkdtempSync(join(tmpdir(), 'worker-channel-'))
  const ctx = fakeContext()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, bots: { a: { id: 'a', name: 'Owner', sessionId: 'a', createdAt: 1 } }, rooms: {}, mainBotIds: ['a'] }))
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = options => { route = options; return register(options) }
  const rt = createRuntime(ctx, { home, memory: false })
  await rt.load()
  const fetch = (endpoint, headers) => route.fetch(new Request('http://dsh.internal/api/bot', {
    method: 'POST', headers: { host: 'localhost:7000', ...headers },
    body: JSON.stringify({ endpoint, payload: { botId: 'a', action: 'limit', limit: 2 } }),
  }))
  for (const endpoint of ['workerCommand', 'workerSnapshot']) {
    assert.equal((await fetch(endpoint, {})).status, 403)
    assert.equal((await fetch(endpoint, { origin: 'https://other.test' })).status, 403)
    assert.equal((await rt.channelCall(endpoint, { botId: 'a' }, undefined, true)).ok, false)
    const response = await fetch(endpoint, { origin: 'http://localhost:7000', 'sec-fetch-site': 'same-origin' })
    const result = await response.json()
    assert.equal(result.value?.limit, 2, JSON.stringify(result.error))
    // Desktop checks dsh-app://app, then replaces browser metadata with its Host cookie.
    const desktop = { host: '127.0.0.1:7000', cookie: `dsh-desktop-session=${'a'.repeat(43)}`, 'content-type': 'application/json' }
    for (const override of [{ cookie: '' }, { cookie: 'session=fixture' }, { cookie: 'dsh-desktop-session=' }, { host: 'example.org' }, { origin: 'null' }, { origin: 'https://other.test' }, { 'sec-fetch-site': 'cross-site' }]) {
      assert.equal((await fetch(endpoint, { ...desktop, ...override })).status, 403)
    }
    const forwarded = await fetch(endpoint, desktop)
    assert.equal(forwarded.status, 200)
    assert.equal((await forwarded.json()).value.limit, 2)
  }
})
test('worker channel rejects remote, originless and indirect commands before opening the store', async () => {
  const writes = []
  const routes = workerRoutes({ snapshot, command: async id => writes.push(id) })
  const body = { botId: 'a', action: 'stop', workerId: 'w1' }
  const meta = { requestOrigin: 'http://dsh.internal' }
  for (const request of [{ body }, { body, remote: true, meta }, { body, meta: {} }]) {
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
