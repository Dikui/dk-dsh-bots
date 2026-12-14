// B01–B07, ADR-0004. Exercise real board routes and SQLite with a synthetic
// profile. Only the Cordis registration, default model and text stream are fake.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { apply } from '../index.js'

function host(t, dir = mkdtempSync(join(tmpdir(), 'bots-board-'))) {
  const cleanup = [], routes = new Map(), calls = []
  async function* stream(options) {
    const { promise, resolve } = Promise.withResolvers()
    calls.push({ options, resolve })
    const text = await promise
    yield { type: 'text-delta', text: text ?? 'partial' }
    yield { type: 'finish', reason: { kind: text ? 'stop' : 'error' } }
  }
  apply({
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanup.push(dispose) },
    connection: { fetch: { register(route) { routes.set(route.path, route.fetch) } } },
    get(key) { return { profileContext: { dir }, llm: { stream }, agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'text' }) } }[key] },
  })
  const close = () => { for (const fn of cleanup.splice(0).reverse()) fn() }
  t.after(() => { close(); rmSync(dir, { recursive: true, force: true }) })
  async function post(action, fields = {}, status = 200, headers = {}, route = 'board') {
    const path = '/api/dk-dsh-bots/' + route
    const response = await routes.get(path)(new Request('http://bots.test' + path, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ action, ...fields }),
    }))
    const data = await response.json()
    assert.equal(response.status, status, `${action}: ${data.error || response.status}`)
    return data.tasks ?? data.bot
  }
  return { dir, calls, close, post }
}
async function writer(post) {
  return (await post('create', { name: 'Writer' }, 200, {}, 'probe/create-bot')).id
}

test('An approved result unlocks only direct dependents on the shared board [medium spec]', async t => {
  const { post, calls, close, dir } = host(t)
  assert.deepEqual(await post('list'), [])
  const assignee = await writer(post)
  const [first] = await post('create', { title: 'Draft notes', assignee })
  assert.equal(first.status, 'running')
  const [next] = await post('create', { title: 'Summarize', assignee: 'main-bot', dependsOn: first.id })
  assert.equal(next.status, 'pending')
  await post('run', { id: next.id }, 409)
  await post('approve', { id: first.id }, 409)
  await post('cancel', { id: first.id }, 409)
  calls[0].resolve('approved text')
  await tick()
  const [waiting, review] = await post('list')
  assert.equal(waiting.status, 'pending')
  assert.equal(review.status, 'review')
  assert.equal(review.result, 'approved text')
  assert.equal((await post('approve', { id: first.id }))[0].status, 'running')
  assert.equal(calls[1].options.tools, undefined)
  assert.match(calls[1].options.messages[0].content[0].text, /approved text/)
  calls[1].resolve('summary')
  await tick()
  const done = await post('approve', { id: next.id })
  assert.deepEqual(done.map(task => task.status), ['done', 'done'])
  close()
  const again = host(t, dir)
  assert.deepEqual(await again.post('list'), done)
  await again.post('assign', { id: first.id, assignee: null }, 409)
})

test('Reassignment and cancellation fence late replies [medium regression]', async t => {
  const { post, calls } = host(t)
  const assignee = await writer(post)
  const [{ id }] = await post('create', { title: 'Draft', assignee })
  await post('assign', { id, assignee: 'main-bot' })
  assert.ok(calls[0].options.signal.aborted)
  calls[0].resolve('stale')
  await tick()
  assert.equal((await post('list'))[0].status, 'running')
  await post('cancel', { id })
  calls[1].resolve('stale too')
  await tick()
  const [task] = await post('list')
  assert.equal(task.status, 'cancelled')
  assert.equal(task.result, '')
})

test('Failed or interrupted jobs require explicit retry without exposing partial answers [medium spec]', async t => {
  const api = host(t)
  const assignee = await writer(api.post)
  const [{ id }] = await api.post('create', { title: 'Notes', assignee })
  api.calls[0].resolve(null)
  await tick()
  const [failed] = await api.post('list')
  assert.equal(failed.status, 'pending')
  assert.equal(failed.result, 'model_failed')
  await api.post('run', { id })
  api.close()
  const restart = host(t, api.dir)
  assert.equal((await restart.post('list'))[0].result, 'interrupted')
  await restart.post('run', { id })
  restart.calls[0].resolve('finished')
  await tick()
  assert.equal((await restart.post('list'))[0].result, 'finished')
})

test('Deleting an assignee returns its open tasks to the board [medium spec]', async t => {
  const { post, calls } = host(t)
  const assignee = await writer(post)
  const [{ id }] = await post('create', { title: 'Notes', assignee })
  await post('delete', { botId: assignee }, 200, {}, 'probe/delete-bot')
  assert.ok(calls[0].options.signal.aborted)
  const [unassigned] = await post('list')
  assert.equal(unassigned.assignee, null)
  assert.equal(unassigned.status, 'pending')
  assert.equal((await post('complete', { id }))[0].status, 'done')
})

test('Only explicit valid assignments can trigger work [small spec]', async t => {
  const { post, calls } = host(t)
  await post('create', { title: 'test' }, 403, { origin: 'https://other.test' })
  await post('create', { title: 'test' }, 415, { 'content-type': 'text/plain' })
  await post('create', { title: 'test', dependsOn: 'missing' }, 400)
  await post('create', { title: 'test', assignee: 'missing' }, 400)
  const [first] = await post('create', { title: '@writer-bot no assignment' })
  const [child] = await post('create', { title: 'Follow-up', dependsOn: first.id })
  await post('complete', { id: child.id }, 409)
  await post('cancel', { id: child.id })
  assert.deepEqual((await post('list'))[1], first)
  assert.equal(calls.length, 0)
})
