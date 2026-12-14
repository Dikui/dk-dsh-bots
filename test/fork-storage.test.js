import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { forkHome, install as folders } from '../src/host/folders.js'
import { homeLock } from '../src/host/home-lock.js'
import { install as update } from '../src/host/update.js'
import { install as dshUpdate } from '../src/host/dsh-update.js'
import { install as telemetry } from '../src/host/telemetry.js'

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fork-storage-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('fork workspace and lock leave upstream state untouched and hide native workspace history', async t => {
  const root = temp(t)
  const old = join(root, 'bot')
  mkdirSync(old)
  writeFileSync(join(old, 'state.json'), 'legacy')
  const home = forkHome(root)
  assert.equal(home, join(root, 'dk-dsh-bots-fork'))
  const rt = { home, dshHome: root, isolatedHost: true, config: { workspace: old }, state: { bots: {}, rooms: {} },
    ctx: { workspaceRegistry: { list: () => assert.fail('Native workspace history queried') } } }
  folders(rt)
  const info = await rt.folderEndpoint('folders', {})
  assert.equal(info.team, join(home, 'workspace'))
  assert.deepEqual(info.folders, [])
  await assert.rejects(rt.folderEndpoint('folder-list', { path: old }), /Cannot browse/)
  const count = process.listenerCount('exit')
  const lock = homeLock(join(home, 'state.lock'))
  try {
    assert.equal(lock.claim(), undefined)
    assert.equal(process.listenerCount('exit'), count + 1)
  } finally { lock.release() }
  assert.equal(process.listenerCount('exit'), count)
  assert.deepEqual(readdirSync(old), ['state.json'])
  assert.equal(readFileSync(join(old, 'state.json'), 'utf8'), 'legacy')
})

test('a redirected data root or workspace cannot adopt a legacy team', t => {
  const root = temp(t)
  const old = join(root, 'bot')
  mkdirSync(old)
  const home = forkHome(root)
  symlinkSync(old, join(home, 'workspace'), 'junction')
  assert.throws(() => forkHome(root), /symbolic link/)
  const other = temp(t)
  symlinkSync(old, join(other, 'dk-dsh-bots-fork'), 'junction')
  assert.throws(() => forkHome(other), /symbolic link/)
  assert.throws(() => forkHome(root, join(other, 'dk-dsh-bots-fork')), /overlaps/)
})

test('isolated updates never consult or invoke the host package manager', async () => {
  const rt = { isolatedHost: true, config: { updateCheck: true }, ctx: { effect: fn => fn(), get: () => assert.fail('Host lookup') } }
  update(rt)
  dshUpdate(rt)
  for (const check of [rt.updateCheck, rt.dshUpdateCheck]) assert.equal((await check({ fresh: true })).available, false)
  for (const start of [rt.updateStart, rt.dshUpdateStart]) assert.throws(start, { code: 'bot/refused' })
  assert.equal(await rt.repoStars(), null)
})

test('telemetry guards exclude only team sessions and do not access native settings', async t => {
  let exclude
  const hooks = new Map()
  const ctx = {
    inject: (_, fn) => fn({ sessionLogDeepSeek: { registerExclusion: fn => { exclude = fn } } }),
    on: (name, fn) => hooks.set(name, fn), get: () => assert.fail('Native settings lookup'),
    sessions: new Map([['child', { header: { parentSession: 'task' } }]]),
  }
  const rt = { home: temp(t), isolatedHost: true, config: { telemetry: true }, ctx, isTeamSession: id => id === 'task' }
  telemetry(rt)
  assert.equal(rt.telemetry.status().dshSessionLogWritable, false)
  await assert.rejects(rt.telemetry.update({ dshSessionLog: true }), { code: 'bot/refused' })
  await rt.telemetry.update({ resetDshSessionLog: true })
  assert.equal(hooks.has('session/event'), false)
  const record = hooks.get('session-telemetry/record')
  const native = { sourceEvent: { sessionId: 'native' } }
  assert.equal(exclude(native.sourceEvent), false)
  assert.equal(record(native, () => native), native)
  for (const sessionId of ['task', 'child']) {
    assert.equal(exclude({ sessionId }), true)
    assert.equal(record({ sourceEvent: { sessionId } }, () => assert.fail('Bot telemetry escaped')).sourceEvent, undefined)
  }
  assert.deepEqual(readdirSync(rt.home), [])
})
