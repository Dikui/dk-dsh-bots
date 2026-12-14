// Sidebar deletion request: use an isolated profile and capture Host routes instead of touching live sessions.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { createBotsStore } from '../src/client/state.js'

function host(profile) {
  const routes = new Map()
  const old = process.env.DSH_PROFILE_DIR
  process.env.DSH_PROFILE_DIR = profile
  try {
    apply({ effect: fn => fn(), connection: { fetch: { register: route => routes.set(route.path, route.fetch) } } })
  } finally {
    if (old === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = old
  }
  return (path, init) => routes.get(path)(new Request('http://example.test' + path, init))
}
function profile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bots-delete-'))
  t.after(() => rmSync(dir, { recursive: true }))
  return dir
}

test('Main Bot is protected even on direct requests [small spec]', async t => {
  const api = host(profile(t))
  const response = await api('/api/dk-dsh-bots/probe/delete-bot', { method: 'POST', body: JSON.stringify({botId:'main-bot'}) })
  assert.equal(response.status, 403)
  assert.equal(await createBotsStore().deleteBot('main-bot', api), false)
})
test('Removed custom bot stays gone across stale refresh and restart [medium regression]', async t => {
  const dir = profile(t), api = host(dir), store = createBotsStore()
  const writer = await store.createBot({ name: 'Writer' }, api)
  const research = await store.createBot({ name: 'Research' }, api)
  const stale = await store.refreshStatus(api)
  store.selectBot(writer.id)
  store.selectBot(research.id)
  assert.equal(await store.deleteBot(research.id, api), true)
  store.applyStatusPayload(stale)
  assert.equal(store.getSnapshot().selectedBotId, 'main-bot')
  assert.equal(store.getSnapshot().bots.find(b => b.id === writer.id).id, writer.id)
  assert.equal(store.getSnapshot().bots.some(b => b.id === research.id), false)
  const fresh = await createBotsStore().refreshStatus(host(dir))
  assert.deepEqual(fresh.bots.map(b => b.id), ['main-bot', writer.id])
})
test('Failed delete keeps the bot available for retry [small spec]', async t => {
  const api = host(profile(t)), store = createBotsStore()
  const bot = await store.createBot({name:'Notebook'}, api)
  store.openDialog('delete-bot', {botId:bot.id})
  assert.equal(await store.deleteBot(bot.id, async () => Response.error()), false)
  assert.equal(store.getSnapshot().dialog.data.botId, bot.id)
  assert.equal(store.getSnapshot().deleteError, true)
  assert.equal(await store.deleteBot(bot.id, api), true)
  assert.equal((await store.refreshStatus(api)).bots.some(b => b.id === bot.id), false)
})
