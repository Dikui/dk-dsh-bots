// DS-Bot sidebar actions: exercise public owner routes in temporary profiles only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply } from '../index.js'
import { createBotsStore } from '../src/client/state.js'
import { openDatabase } from '../src/host/chat.js'

function profile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'roster-'))
  t.after(() => rmSync(dir, { recursive: true }))
  return dir
}

// Replace Cordis registration, not storage or request handling.
function host(t, dir) {
  const routes = new Map(), cleanup = []
  const close = () => cleanup.splice(0).reverse().forEach(fn => fn())
  t.after(close)
  apply({
    get: key => key === 'profileContext' ? { dir } : undefined,
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanup.push(dispose) },
    connection: { fetch: { register(route) { routes.set(route.path, route.fetch) } } },
  })
  async function call(action, body) {
    const path = '/api/dk-dsh-bots/' + action
    const response = await routes.get(path)(new Request('https://example.test' + path, {
      method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }))
    return { code: response.status, ...await response.json() }
  }
  return {
    close, call, bots: async () => (await call('probe/status')).bots,
    update: (botId, action, patch) => call('probe/update-bot', { botId, action, ...patch }),
  }
}

// Reproduce pre-upgrade profiles independently of the current defaults.
function previousRoster(t, dir) {
  const db = openDatabase(dir)
  const rows = [
    { id: 'main-bot', name: 'Main Bot', isMain: true },
    { id: 'research-bot', name: 'Research Bot', isMain: false },
    { id: 'writer-bot', name: 'Writer Bot', isMain: false },
    { id: 'repo-watcher', name: 'Repo Watcher', isMain: false },
  ]
  db.exec('CREATE TABLE bot_roster (id INTEGER PRIMARY KEY, data TEXT NOT NULL)')
  db.prepare('INSERT INTO bot_roster VALUES (1, ?)').run(JSON.stringify(rows))
  db.close()
  return host(t, dir)
}

test('Only Main Bot starts by default; roles can be omitted or cleared', async t => {
  const dir = profile(t), api = host(t, dir)
  for (const bots of [createBotsStore().getSnapshot().bots, await api.bots()]) {
    assert.deepEqual(bots.map(b => [b.id, b.role]), [['main-bot', '']])
  }
  const { bot } = await api.call('probe/create-bot', { name: 'Writer Bot' })
  assert.equal(bot.role, '')
  await api.update(bot.id, 'edit', { role: 'Write' })
  assert.equal((await api.update(bot.id, 'edit', { role: '  ' })).bot.role, '')
  api.close()
  assert.equal((await host(t, dir).bots())[1].role, '')
})

test('Upgrades remove only untouched examples, keeping edits and conversations', async t => {
  const dir = profile(t), api = previousRoster(t, dir)
  await api.update('research-bot', 'edit', { name: 'My researcher' })
  await api.update('writer-bot', 'edit', { role: 'Notes & synthesis', avatarId: 'cloud', ink: 'violet' })
  await api.call('chat', { botId: 'writer-bot', action: 'load' })
  await api.update('repo-watcher', 'edit', { role: '代码仓只读巡检与提醒', avatarId: 'radar', ink: 'slate' })
  api.close()
  assert.deepEqual((await host(t, dir).bots()).map(b => b.name), ['Main Bot', 'My researcher', 'Writer Bot'])
})

test('Hiding the active bot selects the main tile without losing its draft [medium spec]', async t => {
  const api = previousRoster(t, profile(t)), store = createBotsStore()
  store.applyStatusPayload({ bots: await api.bots() })
  const request = async (url, init) => Response.json(await api.call(url.split('/').slice(-2).join('/'), JSON.parse(init.body)))
  t.mock.method(globalThis, 'fetch', async (url, init) => Response.json(await api.call('chat', JSON.parse(init.body))))
  store.selectBot('writer-bot')
  await store.chat('writer-bot')
  store.draft('writer-bot', 'Notes')
  await store.updateBot('writer-bot', 'flags', { hidden: true }, request)
  assert.equal(store.getSnapshot().selectedBotId, 'main-bot')
  await store.updateBot('writer-bot', 'flags', { hidden: false }, request)
  assert.equal(store.getSnapshot().chats['writer-bot'].draft, 'Notes')
  assert.equal(store.getSnapshot().bots.find(b => b.id === 'writer-bot').hidden, false)
})

test('Board snapshots keep one task and derive per-bot approvals after reassignment', async () => {
  const store = createBotsStore()
  store.applyStatusPayload({ bots: ['main-bot', 'writer-bot', 'research-bot'].map(id => ({ id })) })
  const load = assignee => store.board('list', {}, async () => Response.json({ tasks: [
    { id: 'one', status: 'review', assignee, dependsOn: 'parent' },
  ] }))
  await load('writer-bot')
  const count = id => store.getSnapshot().bots.find(b => b.id === id).needsYouCount
  assert.equal(count('writer-bot'), 1)
  await load('research-bot')
  assert.equal(count('writer-bot'), 0)
  assert.equal(count('research-bot'), 1)
  assert.equal(store.getSnapshot().tasks.length, 1)
  assert.equal(store.getSnapshot().tasks[0].dependsOn, 'parent')
})

test('Migration retains stock exclusions and custom bots without leaking thread bindings [medium regression]', async t => {
  const dir = profile(t)
  writeFileSync(join(dir, 'dk-dsh-bots.removed.json'), JSON.stringify(['writer-bot', 'main-bot']))
  const db = openDatabase(dir)
  const old = { id: 'reader', name: 'Reader', role: 'Summarize', currentSessionId: 'old', pastSessionIds: ['older'] }
  db.prepare('INSERT INTO custom_bots VALUES (?, ?)').run(old.id, JSON.stringify(old))
  db.close()
  const api = host(t, dir), bots = await api.bots()
  assert.deepEqual(bots.map(b => b.id), ['main-bot', 'reader'])
  assert.ok(bots.every(b => !('currentSessionId' in b || 'pastSessionIds' in b)))
  assert.equal((await api.call('probe/delete-bot', { botId: old.id })).ok, true)
  api.close()
  assert.deepEqual((await host(t, dir).bots()).map(b => b.id), ['main-bot'])
})

// Upgrade regression: the legacy host recorded deletions after SQLite initialization.
test('Late legacy deletions persist across roster reloads [medium regression]', async t => {
  const dir = profile(t), api = previousRoster(t, dir)
  const { bot } = await api.call('probe/create-bot', { name: 'Writer Bot' })
  await api.update('research-bot', 'main', { isMain: true })
  api.close()
  const file = join(dir, 'dk-dsh-bots.removed.json')
  writeFileSync(file, JSON.stringify(['research-bot', 'writer-bot', 'repo-watcher', bot.id]))
  const restarted = host(t, dir)
  const expected = ['main-bot', 'research-bot', bot.id]
  assert.deepEqual((await restarted.bots()).map(b => b.id), expected)
  restarted.close()
  writeFileSync(file, '[]')
  assert.deepEqual((await host(t, dir).bots()).map(b => b.id), expected)
})

test('Only a visible main can occupy the first tile across role changes [medium spec]', async t => {
  const dir = profile(t), api = previousRoster(t, dir)
  assert.equal((await api.update('main-bot', 'main', { isMain: false })).code, 403)
  await api.update('writer-bot', 'flags', { hidden: true })
  const promoted = await api.update('writer-bot', 'main', { isMain: true })
  assert.equal(promoted.bot.hidden, false)
  assert.equal(promoted.status.bots[0].id, 'main-bot')
  assert.equal((await api.update('writer-bot', 'flags', { hidden: true })).code, 403)
  assert.equal((await api.call('probe/delete-bot', { botId: 'writer-bot' })).code, 403)
  const demoted = await api.update('main-bot', 'main', { isMain: false })
  assert.equal(demoted.status.bots[0].id, 'writer-bot')
  assert.equal((await api.call('probe/delete-bot', { botId: 'main-bot' })).ok, true)
  api.close()
  assert.deepEqual((await host(t, dir).bots()).map(b => b.id), ['writer-bot', 'research-bot', 'repo-watcher'])
})

test('Bot details, section and notification flags persist within one profile [medium spec]', async t => {
  const dir = profile(t), api = host(t, dir)
  const { bot } = await api.call('probe/create-bot', { name: 'Maker' })
  const details = { name: 'Editor', role: 'Proofread', avatarId: 'cloud', ink: 'amber' }
  const edited = await api.update(bot.id, 'edit', { ...details, isMain: true, currentSessionId: 'native' })
  assert.deepEqual(edited.bot, { ...bot, ...details })
  await api.update(bot.id, 'rename', { name: '  Reviewer  ' })
  await api.update(bot.id, 'flags', { muted: true, hidden: true, pinned: true, unread: true })
  await api.update(bot.id, 'flags', { hidden: false })
  const grouped = await api.update(bot.id, 'section', { section: ' Team ' })
  assert.deepEqual(grouped.bot, { ...bot, ...details, name: 'Reviewer', muted: true, hidden: false, pinned: true, unread: true, section: 'Team' })
  api.close()
  const again = host(t, dir)
  assert.deepEqual(await again.bots(), grouped.status.bots)
  assert.equal((await again.update(bot.id, 'section', { section: '' })).bot.section, '')
  assert.ok(!(await host(t, profile(t)).bots()).some(b => b.id === bot.id))
})

test('Duplicate starts with a fresh private thread instead of inheriting main privileges [medium spec]', async t => {
  const api = host(t, profile(t))
  const original = await api.call('chat', { botId: 'main-bot', action: 'load' })
  const { bot, status } = await api.update('main-bot', 'duplicate', { name: 'Copy' })
  assert.equal(bot.name, 'Copy')
  assert.equal(bot.role, status.bots[0].role)
  assert.equal(bot.isMain, false)
  assert.notEqual(bot.id, 'main-bot')
  const loaded = await api.call('chat', { botId: bot.id, action: 'load' })
  assert.ok(loaded.threadId && original.threadId && loaded.threadId !== original.threadId)
})

test('Malformed updates cannot partially change the roster [small spec]', async t => {
  const api = previousRoster(t, profile(t)), initial = await api.bots()
  for (const [action, patch] of [['flags', { pinned: true, muted: 1 }], ['edit', { role: 'Test', name: '  ' }], ['main', { isMain: 'false' }], ['unknown', {}]]) {
    assert.equal((await api.update('writer-bot', action, patch)).code, 400)
  }
  assert.equal((await api.update('missing', 'duplicate')).code, 404)
  assert.deepEqual(await api.bots(), initial)
})
