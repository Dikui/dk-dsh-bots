// Session isolation request: exercise the owner-only Fetch boundary with a synthetic DSH profile.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const chat = '/api/dk-dsh-bots/chat'
const main = { botId: 'main-bot', action: 'load' }
function profile(t) {
  const path = mkdtempSync(join(tmpdir(), 'private-bots-'))
  t.after(() => rmSync(path, { recursive: true }))
  return path
}

// Substitute only Cordis registration, default model config and the model adapter.
function host(dir, stream) {
  const routes = new Map(), cleanup = []
  const old = process.env.DSH_PROFILE_DIR
  delete process.env.DSH_PROFILE_DIR
  try {
    apply({
      effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanup.push(dispose) },
      connection: { fetch: { register(route) { routes.set(route.path, route.fetch) } } },
      get(key) {
        if (key === 'profileContext') return { dir }
        assert.ok(['llm', 'agentDefaultModel'].includes(key), key)
        return key === 'llm' ? { stream } : { currentSelection: () => ({ provider: 'local', model: 'test' }) }
      },
    })
  } finally {
    if (old === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = old
  }
  return {
    close() { for (const fn of cleanup.splice(0).reverse()) fn() },
    async post(body, path = chat, headers = {}) {
      assert.ok(routes.has(path), `missing route ${path}`)
      const response = await routes.get(path)(new Request('http://example.test' + path, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
      }))
      return { status: response.status, ...await response.json() }
    },
    routes,
  }
}

test('Each Bot opens only its own private threads after a restart [medium regression]', async t => {
  const dir = profile(t), api = host(dir)
  t.after(() => api.close())
  assert.equal(api.routes.has('/api/dk-dsh-bots/probe/create-bot-session'), false)
  assert.equal(api.routes.has('/api/dk-dsh-bots/probe/handoff'), false)
  const first = await api.post(main)
  assert.ok(first.threadId)
  assert.deepEqual(first.messages, [])
  const next = await api.post({ ...main, action: 'new' })
  assert.notEqual(next.threadId, first.threadId)
  assert.deepEqual(next.threads.map(x => x.id), [next.threadId, first.threadId])
  api.close()
  const again = host(dir)
  t.after(() => again.close())
  assert.equal((await again.post(main)).threadId, next.threadId)
  assert.equal((await again.post({ ...main, botId: 'writer-bot', threadId: next.threadId })).status, 404)
  assert.equal((await again.post({ ...main, threadId: 'native-dsh' })).status, 404)
})

test('The default model receives only the requested Bot thread [medium spec]', async t => {
  const calls = [], dir = profile(t)
  const api = host(dir, async function* (options) {
    calls.push(options)
    yield { type: 'reasoning-delta', text: 'hidden' }
    yield { type: 'text-delta', text: 'reply' }
    yield { type: 'block-end', block: { type: 'text', text: 'reply' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  t.after(() => api.close())
  const { threadId } = await api.post(main)
  const send = { ...main, action: 'send', threadId, text: 'first' }
  const first = await api.post(send)
  assert.deepEqual(first.messages, [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'reply' }])
  assert.equal(first.threads[0].title, 'first')
  const second = await api.post({ ...main, action: 'new' })
  await api.post({ ...send, threadId: second.threadId, text: 'second' })
  await api.post({ ...send, text: 'third' })
  assert.equal((await api.post({ ...send, botId: 'writer-bot' })).status, 404)
  assert.deepEqual(calls.map(c => c.messages.map(m => m.content[0].text)), [['first'], ['second'], ['first', 'reply', 'third']])
  assert.ok(calls.every(c => c.provider === 'local' && c.model === 'test' && !c.sessionId && !c.tools))
  api.close()
  const restart = host(dir)
  t.after(() => restart.close())
  assert.equal((await restart.post({ ...main, threadId })).messages.length, 4)
})

test('Incomplete model responses never persist partial turns [small spec]', async t => {
  const api = host(profile(t), async function* () {
    yield { type: 'text-delta', text: 'partial' }
    yield { type: 'finish', reason: { kind: 'error' } }
  })
  t.after(() => api.close())
  const { threadId } = await api.post(main)
  assert.equal((await api.post({ ...main, action: 'send', threadId, text: 'retry' })).status, 502)
  assert.deepEqual((await api.post(main)).messages, [])
})

test('Browser requests from other origins cannot open threads [small spec]', async t => {
  const api = host(profile(t))
  t.after(() => api.close())
  assert.equal((await api.post(main, chat, { origin: 'https://other.test' })).status, 403)
  assert.equal((await api.post(main, chat, { 'content-type': 'text/plain' })).status, 415)
})
