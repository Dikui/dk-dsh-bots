import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { TEAM_TOOLS } from '../src/host/constants.js'
import { fakeContext } from './fake-ctx.js'

function openRuntime(home) {
  const ctx = fakeContext()
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => {
    if (route.path === '/api/bot') ctx.route = route
    return register(route)
  }
  const rt = apply(ctx, { home, github: false })
  const call = async (endpoint, payload) => (
    await (await ctx.route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))).json()
  )
  return { ctx, rt, call }
}

const LEGACY_TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

test('TEAM_TOOLS exposes no template tools', () => {
  assert.equal(TEAM_TOOLS.some(name => /template/i.test(name)), false)
})

for (const legacy of [false, true]) {
  test(legacy ? 'legacy templates stay on disk but are not served' : 'saving a Bot does not seed role templates', async t => {
    const home = mkdtempSync(join(tmpdir(), 'dkb-roles-'))
    const path = join(home, 'state.json')
    const templates = [{ id: 'custom', name: 'Custom', role: 'Old', instructions: 'Old brief' }]
    writeFileSync(path, JSON.stringify(legacy ? { ...LEGACY_TEAM, templates } : LEGACY_TEAM))
    const { ctx, call } = openRuntime(home)
    t.after(async () => {
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })
    const state = await call('state', { since: -1 })
    assert.equal(state.ok, true)
    assert.equal('templates' in state.value, false)
    for (const endpoint of ['template-save', 'template-delete']) {
      const response = await call(endpoint, templates[0])
      assert.equal(response.error.code, 'bot/not-found')
      assert.match(response.error.message, /Unknown endpoint/)
    }
    const result = await call('update-bot', { id: 'm1', role: 'Lead', instructions: 'Coordinate tasks.' })
    assert.equal(result.ok, true, result.error?.message)
    const saved = JSON.parse(readFileSync(path, 'utf8'))
    assert.deepEqual(saved.templates, legacy ? templates : undefined)
    assert.equal(saved.bots.m1.role, 'Lead')
    assert.equal(saved.bots.m1.instructions, 'Coordinate tasks.')
  })
}
