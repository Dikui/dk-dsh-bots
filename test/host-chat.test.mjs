// Session isolation request: exercise the owner-only Fetch boundary with a synthetic DSH profile.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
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
  const { bot: writer } = await api.post({ name: 'Writer' }, '/api/dk-dsh-bots/probe/create-bot')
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
  assert.equal((await again.post({ ...main, botId: writer.id, threadId: next.threadId })).status, 404)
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
  const { bot: writer } = await api.post({ name: 'Writer' }, '/api/dk-dsh-bots/probe/create-bot')
  const send = { ...main, action: 'send', threadId, text: 'first' }
  const first = await api.post(send)
  assert.deepEqual(first.messages, [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'reply' }])
  assert.equal(first.threads[0].title, 'first')
  const second = await api.post({ ...main, action: 'new' })
  await api.post({ ...send, threadId: second.threadId, text: 'second' })
  await api.post({ ...send, text: 'third' })
  assert.equal((await api.post({ ...send, botId: writer.id })).status, 404)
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

// A04–A07: legacy private data is indexed without changing thread identity.
test('Search finds pre-upgrade turns only within their owning Bot [medium regression]', async t => {
  const dir = profile(t)
  mkdirSync(join(dir, 'dk-dsh-bots'))
  const db = new DatabaseSync(join(dir, 'dk-dsh-bots', 'chat.sqlite'))
  db.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY,bot TEXT,title TEXT DEFAULT '',updated INTEGER DEFAULT 0);
    CREATE TABLE turns(seq INTEGER PRIMARY KEY,thread TEXT,prompt TEXT,reply TEXT,provider TEXT,model TEXT);
    INSERT INTO threads VALUES('old','main-bot','old',1),('latest','main-bot','latest',2),('other','writer-bot','other',3);
    INSERT INTO turns VALUES(1,'old','版本号 "alpha"','周报 50%','local','test'),
      (2,'other','版本号 "alpha"','周报 50%','local','test');`)
  db.close()
  const api = host(dir)
  t.after(() => api.close())
  const find = { ...main, action: 'search', query: '版本号' }
  for (const query of ['版本号', '"alpha"', '周报', '%', '50%']) {
    const { hits } = await api.post({ ...find, query })
    assert.deepEqual(hits, [{ prompt: '版本号 "alpha"', reply: '周报 50%', threadId: 'old' }])
  }
  assert.deepEqual((await api.post({ ...find, threadId: 'latest' })).hits, [])
  assert.equal((await api.post({ ...find, threadId: 'other' })).status, 404)
  assert.equal((await api.post({ ...find, query: '  ' })).status, 400)
  assert.equal((await api.post(main)).threadId, 'latest')
})

test('Automatic handoff keeps a stable transcript and resumes from the checkpoint after restart [medium spec]', async t => {
  const dir = profile(t), calls = []
  async function* model(options) {
    calls.push(options)
    const text = options.system.startsWith('Summarize') ? 'checkpoint: release 42' : 'ok'
    yield { type: 'text-delta', text }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const api = host(dir, model)
  t.after(() => api.close())
  const { threadId } = await api.post(main)
  const send = { ...main, action: 'send', threadId }
  for (const text of ['release 42' + 'X'.repeat(31000), 'recent', 'Z'.repeat(16000)]) {
    assert.equal((await api.post({ ...send, text })).status, 200)
  }
  assert.match(calls.at(-1).messages[0].content[0].text, /checkpoint: release 42[\s\S]+recent/)
  assert.ok(calls.every(c => !c.tools && !c.sessionId && !c.system.includes('release 42')))
  api.close()
  const restart = host(dir, model)
  t.after(() => restart.close())
  const result = await restart.post({ ...send, text: 'continue' })
  assert.equal(result.threadId, threadId)
  assert.equal(result.segmentEpoch, 2)
  assert.equal(result.messages.length, 8)
  assert.match(calls.at(-1).messages[0].content[0].text, /checkpoint: release 42/)
  const { hits } = await restart.post({ ...main, action: 'search', query: 'release 42' })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].prompt, result.messages[0].content)
})

test('A failed answer leaves the previous segment intact even when summarization fails [medium spec]', async t => {
  let fail = false, last
  const api = host(profile(t), async function* (options) {
    if (options.system.startsWith('Summarize') || fail) throw new Error('offline')
    last = options.messages
    yield { type: 'text-delta', text: 'ok' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  t.after(() => api.close())
  const send = { ...main, action: 'send', text: 'keep original context' + 'x'.repeat(25000) }
  await api.post(send)
  fail = true
  assert.equal((await api.post(send)).status, 502)
  const before = await api.post(main)
  assert.equal(before.segmentEpoch, 1)
  assert.equal(before.messages.length, 2)
  fail = false
  assert.equal((await api.post({ ...send, text: 'z'.repeat(26000) })).segmentEpoch, 2)
  assert.match(last[0].content[0].text, /keep original context/)
})
