import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { createWorkerRuntime } from '../src/host/worker-runtime.js'
import { createWorkerStore } from '../src/host/worker-store.js'

async function until(check) {
  const end = Date.now() + 3000
  while (!check()) {
    if (Date.now() > end) assert.fail('Worker did not settle')
    await tick()
  }
}
function fixture(t, execute) {
  const home = mkdtempSync(join(tmpdir(), 'bots-workers-'))
  const state = { bots: { a: { id: 'a', sessionId: 'home1' }, b: { id: 'b', sessionId: 'home2' } } }
  const delivered = [], errors = []
  const rt = {
    home, state, teamWriteLease: () => 1, assertTeamWriteLease: l => assert.equal(l, 1),
    botOf: id => state.bots[id], chatOf: id => state.bots[id].sessionId,
    selfOf: sid => Object.values(state.bots).find(b => b.sessionId === sid)?.id,
    deliver: async msg => { delivered.push({ ...msg, target: rt.chatOf(msg.toId) }); return msg.exchangeId },
    warn: (...args) => errors.push(args),
  }
  const runtime = createWorkerRuntime(rt, { createStore: createWorkerStore, execute,
    resolveDirectory: () => home, validateDirectory: () => true })
  t.after(() => {
    runtime.dispose()
    rmSync(home, { recursive: true, force: true })
    assert.deepEqual(errors, [])
  })
  return { rt, runtime, delivered }
}
const request = { action: 'create', title: 'Read docs', prompt: 'Check the project documentation' }
test('restart holds follow-ups to interrupted edits until an explicit resume', async t => {
  let starts = 0
  const { rt, runtime } = fixture(t, async () => { starts++; return 'reviewed' })
  const db = createWorkerStore(join(rt.home, 'workers.sqlite'))
  const { worker } = db.command('a', { ...request, mode: 'write', cwd: rt.home })
  db.claim('a')
  db.command('a', { action: 'send', workerId: worker.id, prompt: 'Continue after edit' })
  db.close()
  runtime.recover()
  const recovered = runtime.snapshot('a')
  assert.deepEqual(recovered.runs.map(r => r.status), ['interrupted', 'queued'])
  assert.equal(recovered.workers[0].status, 'paused')
  assert.equal(starts, 0)
  await runtime.command('a', { action: 'resume', workerId: worker.id })
  await until(() => runtime.snapshot('a').runs[1].status === 'completed')
  assert.equal(starts, 1)
})
test('private worker reports only to current Home after handoff and resumes the same execution session', async t => {
  const sessionId = 'session-dk-worker-fixture'
  let release
  const { rt, runtime, delivered } = fixture(t, async (_, { worker, bind }) => {
    if (!worker.sessionId) {
      await bind(sessionId)
      await new Promise(resolve => { release = resolve })
    } else assert.equal(worker.sessionId, sessionId)
    return 'verified'
  })
  const { worker } = await runtime.command('a', request)
  await until(() => release)
  assert.equal(runtime.workerOf(sessionId).id, worker.id)
  assert.equal(runtime.snapshot('b').workers.length, 0)
  await assert.rejects(runtime.command('b', { action: 'stop', workerId: worker.id }))
  assert.equal(runtime.context('b'), '')
  assert.match(runtime.context('a'), /Read docs/)
  rt.state.bots.a.sessionId = 'next-home'
  release()
  await until(() => delivered.length === 1)
  assert.equal(delivered[0].target, 'next-home')
  assert.equal(delivered[0].recordExchange, false)
  assert.equal(runtime.workerOf(sessionId), undefined)
  await runtime.command('a', { action: 'send', workerId: worker.id, prompt: 'Check again' })
  await until(() => delivered.length === 2)
  assert.notEqual(delivered[0].idempotencyKey, delivered[1].idempotencyKey)
  assert.equal(runtime.snapshot('a').workers.length, 1)
})
test('stop revokes the active session before an executor can return a late result', async t => {
  const sid = 'session-dk-worker-stop'
  const { runtime, delivered } = fixture(t, async (_, { bind, signal }) => {
    await bind(sid)
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    return 'must not be delivered'
  })
  const { worker } = await runtime.command('a', request)
  await until(() => runtime.workerOf(sid))
  await runtime.command('a', { action: 'stop', workerId: worker.id })
  await until(() => runtime.snapshot('a').runs[0].status === 'cancelled')
  assert.equal(runtime.workerOf(sid), undefined)
  assert.equal(delivered.length, 0)
})
