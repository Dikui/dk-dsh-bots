import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { install, sqliteLedger } from '../src/host/usage.js'
import { createWorkerStore } from '../src/host/worker-store.js'
import { fakeContext } from './fake-ctx.js'

const message = inputTokens => ({ type: 'assistant/message', data: { turn: 1, step: 0, usage: { inputTokens } } })

function fixture(t, logs) {
  const home = mkdtempSync(join(tmpdir(), 'bots-usage-'))
  const reads = []
  const ctx = fakeContext({ services: {
    sessions: { list: () => [], get: () => undefined },
    sessionPersistence: { list: async () => Object.keys(logs).map(id => ({ header: { id }, revision: '1' })) },
    sessionQuery: { observeSession: async id => {
      reads.push(id)
      if (!logs[id]) throw new Error('cannot read log')
      const events = logs[id].map((event, seq) => ({ ...event, seq }))
      return { source: 'prepared', revision: '1', cursor: events.length - 1, events }
    } },
  } })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  const bots = { b: { id: 'b', name: 'Bot' } }
  const rt = {
    ctx, home, isolatedHost: true, state: { revision: 1, bots, rooms: {} },
    config: { usageRescanAfterMs: 0 }, chatOf: id => id, botOf: id => bots[id],
    load: async () => {}, cachedCatalog: () => [], warn: () => {},
  }
  install(rt)
  return { rt, reads, view: () => rt.usageView({ timeZone: 'UTC' }) }
}

function seedLegacyLedger(home) {
  const book = sqliteLedger(DatabaseSync, join(home, 'usage.sqlite'))
  const row = { session: 'b', key: 'b#1:0:0', kind: 'turn', time: 0, provider: '', model: '', input: 20, output: 0, cacheRead: 0, cacheWrite: 0, calls: 1 }
  book.commit('b', { rows: [row], mark: { through: 1, fold: {}, sealed: true, revision: '1' } })
  book.add({ ...row, key: 'live:1', kind: 'memory', input: 5 })
  book.close()
}

test('isolated usage refolds billed retries once, retaining metered calls and including external and completed Worker sessions', async t => {
  const workerId = 'session-dk-worker-123'
  const stream = [
    { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 10 } } },
    { type: 'chunk', chunk: { type: 'finish' } },
  ]
  const { rt, reads, view } = fixture(t, {
    b: [{ type: 'assistant/attempt', data: { turn: 1, step: 0, stream } }, message(20)],
    current: [message(30)], past: [message(40)], [workerId]: [message(50)], unrelated: [message(1000)],
  })
  rt.externalOwners = new Map([['current', { botId: 'b' }]])
  rt.externalPastOwners = new Map([['past', { botId: 'b' }]])
  const store = createWorkerStore(join(rt.home, 'workers.sqlite'))
  const { worker } = store.command('b', { action: 'create', title: 'task', prompt: 'work', cwd: rt.home })
  store.bind('b', worker.id, workerId)
  store.finish('b', store.claim('b').run.id, 'completed', 'done')
  store.close()

  seedLegacyLedger(rt.home)
  const result = await view()
  assert.equal(result.incomplete, false)
  assert.deepEqual(result.owners.map(owner => owner.key), ['b'])
  assert.equal(result.rows.reduce((sum, r) => sum + r[4], 0), 155)
  assert.equal(result.rows.reduce((sum, r) => sum + r[8], 0), 6)
  assert.deepEqual((await view()).rows, result.rows)
  assert.deepEqual(reads.sort(), ['b', 'current', 'past', workerId])
})

test('usage reads DSH 0.4 event pages without a local session query service', async t => {
  const { rt, view } = fixture(t, { b: [] })
  const get = rt.ctx.get
  rt.ctx.get = name => name === 'sessionQuery' ? undefined : get(name)
  rt.ctx.sessionController = {
    projections: async () => ({ asOfSeq: 0 }),
    events: async () => ({ records: [{ event: { ...message(17), seq: 0 } }], hasMore: false }),
  }
  const result = await view()
  assert.equal(result.incomplete, false)
  assert.equal(result.rows[0][4], 17)
})

test('usage reports repeated unreadable sessions until recovery', async t => {
  const logs = { b: null }
  const { rt, view } = fixture(t, logs)
  seedLegacyLedger(rt.home)
  for (let i = 0; i < 2; i++) {
    const partial = await view()
    assert.equal(partial.incomplete, true)
    assert.equal(partial.failedSessions, 1)
    assert.equal(partial.rows.reduce((sum, row) => sum + row[4], 0), 25)
  }
  logs.b = [message(30)]
  const recovered = await view()
  assert.equal(recovered.incomplete, false)
  assert.equal(recovered.failedSessions, 0)
  assert.equal(recovered.rows.reduce((sum, row) => sum + row[4], 0), 35)
})
