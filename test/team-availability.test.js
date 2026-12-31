import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { evaluateTool } from '../src/host/bot-access-policy.js'
import { grantIdentity } from '../src/host/grant-records.js'

test('team availability RPC applies a persistent overlay, leaves selections intact and rolls back failed writes', async t => {
  const home = mkdtempSync(join(tmpdir(), 'bots-team-rpc-'))
  const file = join(home, 'state.json')
  const selected = ['dsh:tool:sample_lookup', 'dsh:skill:guide', 'dsh:mcp:docs:mcp__docs__read']
  writeFileSync(file, JSON.stringify({ version: 1, mainBotIds: ['a'], revision: 1,
    bots: { a: { id: 'a', sessionId: 'a-s', name: 'A', createdAt: 1, capabilities: ['custom-guide'], dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected } } },
    capabilities: { items: { 'custom-guide': { name: 'custom-guide', kind: 'skill', description: 'custom', content: 'Hello', createdBy: 'a', createdAt: 1, updatedAt: 1 } } },
  }))
  const ctx = fakeContext({ services: { skills: { list: async () => [{ name: 'guide', description: 'guide', source: 'bundled' }] } } })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  ctx.tools.getAll = () => ['sample_lookup', 'mcp__docs__read', 'mcp__docs__write'].map(name => ({ name, description: 'Lookup', execute: async () => 'ok' }))
  let api
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = route => {
    if (route.path === '/api/bot') api = route
    return register(route)
  }
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  rt.resolveAgent = async () => undefined
  rt.toolSources = name => name === 'sample_lookup' ? { pluginId: 'fixture', version: '1', fingerprint: 'fixture' } : undefined
  rt.mcpSources = server => server === 'docs' ? { server, fingerprint: 'fixture' } : undefined
  rt.skillSources = name => name === 'guide' ? { package: 'fixture', version: '1' } : undefined
  await rt.load()
  const bot = rt.state.bots.a
  bot.grantRecords = bot.dshAccess.selected.map(id => ({ id, kind: id.split(':')[1], identity: grantIdentity(rt, id) })).filter(record => record.identity)
  bot.pendingLegacyIds = []
  const rpc = async (endpoint, payload) => (await api.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const toggle = (kind, name, enabled) => rpc('team-capability-availability', { kind, name, enabled })
  const list = async () => {
    const reply = await rpc('list-team-capabilities', {})
    assert.equal(reply.ok, true, JSON.stringify(reply.error))
    return reply.value.items
  }
  assert.equal(rt.channelRoutes().find(r => r.endpoint === 'team-capability-availability').readOnly, false)
  for (const args of [['plugin', 'a', false], ['tool', 'missing', false], ['tool', 'sample_lookup', 'false']]) {
    assert.equal((await toggle(...args)).error.code, 'bot/invalid')
  }
  const save = rt.save
  rt.save = async ({ stage }) => { stage(); throw new Error('simulated write failure') }
  assert.match((await toggle('shared', 'custom-guide', false)).error.message, /simulated write failure/)
  rt.save = save
  assert.equal(rt.state.capabilities.disabledNames?.includes('custom-guide') ?? false, false)
  const entries = [['shared', 'custom-guide', 'disabledNames'], ['tool', 'sample_lookup', 'disabledTools'], ['skill', 'guide', 'disabledSkills'], ['mcp', 'docs', 'disabledMcpServers']]
  for (const enabled of [false, true]) {
    const results = await Promise.all(entries.map(([kind, name]) => toggle(kind, name, enabled)))
    for (const reply of results) assert.equal(reply.ok, true, JSON.stringify(reply.error))
    const items = await list()
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    for (const [kind, name, key] of entries) {
      assert.equal(items.find(row => row.teamKind === kind && row.teamName === name)?.teamDisabled, !enabled, name)
      assert.deepEqual(saved.capabilities[key], enabled ? [] : [name])
    }
    assert.equal(evaluateTool(rt, 'a-s', 'sample_lookup').allow, enabled)
    assert.equal(evaluateTool(rt, 'a-s', 'mcp__docs__read').allow, enabled)
    assert.equal(evaluateTool(rt, 'a-s', 'mcp__docs__write').allow, false)
    assert.deepEqual(saved.bots.a.capabilities, ['custom-guide'])
    assert.deepEqual(new Set(saved.bots.a.dshAccess.selected), new Set(selected))
  }
})

test('team-capability-allowlist enforces confirmation, identity CAS, enable/disable, rollback and epoch bump', async t => {
  const home = mkdtempSync(join(tmpdir(), 'bots-team-allow-'))
  const file = join(home, 'state.json')
  writeFileSync(file, JSON.stringify({ version: 1, globalToolGrantsSeeded: true, mainBotIds: ['chief'], revision: 1,
    bots: {
      chief: { id: 'chief', sessionId: 'chief-s', name: 'Chief', createdAt: 0 },
      a: { id: 'a', sessionId: 'a-s', name: 'A', createdAt: 1, dshAccess: { mode: 'restrict', skills: true, deny: [], allow: [], selected: [] } },
    },
    capabilities: { items: {}, globalToolGrants: {} },
  }))
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const todoTool = { name: 'todo_write', description: 'Todo', parameters: {}, execute: async () => 'ok' }
  const assetTool = { name: 'asset_catalog', description: 'Asset catalog', parameters: {}, execute: async () => 'ok' }
  ctx.tools.getAll = () => [todoTool, assetTool]
  let api
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = route => {
    if (route.path === '/api/bot') api = route
    return register(route)
  }
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  rt.resolveAgent = async () => undefined
  const epochs = []
  rt.contextRuntime = { bumpEpoch: (sid, reason) => epochs.push([sid, reason]) }
  await rt.load()
  const rpc = async (endpoint, payload) => (await api.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const id = grantIdentity(rt, 'dsh:tool:todo_write')
  assert.equal(id, 'dsh:tool:todo_write')
  // Missing confirmation or identity is rejected.
  assert.equal((await rpc('team-capability-allowlist', { id: 'dsh:tool:todo_write', enabled: true, identity: id })).error.code, 'bot/invalid')
  assert.equal((await rpc('team-capability-allowlist', { id: 'dsh:tool:todo_write', enabled: true, confirmed: true })).error.code, 'bot/invalid')
  // Stale identity triggers CAS conflict.
  assert.equal((await rpc('team-capability-allowlist', { id: 'dsh:tool:todo_write', enabled: true, identity: '0'.repeat(64), confirmed: true })).error.code, 'bot/conflict')
  // Rollback on save failure leaves globalToolGrants untouched.
  const origSave = rt.save
  rt.save = async ({ stage }) => { stage(); throw new Error('disk full') }
  assert.match((await rpc('team-capability-allowlist', { id: 'dsh:tool:todo_write', enabled: true, identity: id, confirmed: true })).error.message, /disk full/)
  rt.save = origSave
  assert.equal(rt.state.capabilities.globalToolGrants['dsh:tool:todo_write'], undefined)
  // Enable succeeds, grants evaluateTool access to existing Bot, and bumps epochs.
  const on = await rpc('team-capability-allowlist', { id: 'dsh:tool:todo_write', enabled: true, identity: id, confirmed: true })
  assert.equal(on.ok, true, JSON.stringify(on.error))
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).capabilities.globalToolGrants['dsh:tool:todo_write'], id)
  assert.equal(evaluateTool(rt, 'a-s', 'todo_write').allow, true)
  assert.equal(epochs.some(([, reason]) => reason === 'global-tool-grants-changed'), true)
  // Third-party host plugin tools can also be added to the global allowlist.
  const assetOn = await rpc('team-capability-allowlist', { id: 'dsh:tool:asset_catalog', enabled: true, identity: 'dsh:tool:asset_catalog', confirmed: true })
  assert.equal(assetOn.ok, true, JSON.stringify(assetOn.error))
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).capabilities.globalToolGrants['dsh:tool:asset_catalog'], 'dsh:tool:asset_catalog')
  assert.equal(evaluateTool(rt, 'chief-s', 'todo_write').allow, true)
  // Disable removes the entry even without identity and immediately revokes Bot access.
  const off = await rpc('team-capability-allowlist', { id: 'dsh:tool:todo_write', enabled: false })
  assert.equal(off.ok, true, JSON.stringify(off.error))
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).capabilities.globalToolGrants['dsh:tool:todo_write'], undefined)
  assert.equal(evaluateTool(rt, 'a-s', 'todo_write').allow, false)
  // Team availability pause disables todo_write for Chief as well.
  const pause = await rpc('team-capability-availability', { kind: 'tool', name: 'todo_write', enabled: false })
  assert.equal(pause.ok, true, JSON.stringify(pause.error))
  assert.equal(evaluateTool(rt, 'chief-s', 'todo_write').allow, false)
})
