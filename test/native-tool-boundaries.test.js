import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { grantIdentity } from '../src/host/grant-records.js'
import { buildTeamCapabilities } from '../src/host/team-capabilities.js'

// Permission v1 / issue 04: native tools can be approved only with a stable
// source and scope, and later catalog rows never imply an inherited grant.
test('native tool provenance is pinned and verifyable by global allowlist rows', async () => {
  const todoDef = { name: 'todo_write', description: 'Todo', parameters: {} }
  const ctx = fakeContext({ services: { tools: { getAll: () => [todoDef] }, pluginInventory: { entries: [{ moduleName: 'dsh-tool-todo', enabled: true }] } } })
  const rt = createRuntime(ctx, { home: '/tmp/does-not-exist-bots-v1', github: false, diagnosticsFile: false })
  try {
    assert.match(grantIdentity(rt, 'dsh:tool:todo_write') ?? '', /^[0-9a-f]{64}$/)
    assert.equal(grantIdentity({ ...rt, hostToolDefinition: () => undefined }, 'dsh:tool:todo_write'), undefined)
    rt.state.bots = { a: { id: 'a', name: 'A' } }
    rt.state.capabilities = { items: {}, globalToolGrants: {} }
    const rows = (await buildTeamCapabilities(rt)).items
    const row = rows.find(item => item.id === 'dsh:tool:todo_write')
    assert.equal(row.globalAllowed, false)
    assert.equal(row.globalEligible, true)
    assert.match(row.globalIdentity, /^[0-9a-f]{64}$/)
  } finally { await ctx.dispose() }
})

// Global grants are separate from a Bot's own selection; an invalid or changed
// global source stops granting without an inference from a legacy mode.
test('an invalidated global tool grant stops being effective', async () => {
  const def = { name: 'todo_write', description: 'Todo', parameters: {} }
  let live = [def]
  const ctx = fakeContext({ services: { tools: { getAll: () => live }, pluginInventory: { entries: [{ moduleName: 'dsh-tool-todo', enabled: true }] } } })
  const rt = createRuntime(ctx, { home: '/tmp/does-not-exist-bots-v1', github: false, diagnosticsFile: false })
  try {
    const identity = grantIdentity(rt, 'dsh:tool:todo_write')
    assert.equal(typeof identity, 'string')
    rt.state.bots = { a: { id: 'a', name: 'A' } }
    rt.state.capabilities = { items: {}, globalToolGrants: { 'dsh:tool:todo_write': identity } }
    assert.equal(rt.effectiveDshAccess(rt.botOf?.('a') ?? rt.state.bots.a).selected.includes('dsh:tool:todo_write'), true)
    live = [{ ...def, description: 'different definition' }]
    assert.equal(grantIdentity(rt, 'dsh:tool:todo_write'), undefined)
    assert.equal(rt.effectiveDshAccess(rt.state.bots.a).selected.includes('dsh:tool:todo_write'), false)
  } finally { await ctx.dispose() }
})

test('native tool whose package manifest is absent fails closed without throwing', async () => {
  const readDef = { name: 'read', description: 'Read', parameters: {} }
  const ctx = fakeContext({ services: { tools: { getAll: () => [readDef] }, pluginInventory: { entries: [{ moduleName: 'dsh-tool-fs', enabled: true }] } } })
  const rt = createRuntime(ctx, { home: '/tmp/does-not-exist-bots-v1', github: false, diagnosticsFile: false })
  try {
    assert.equal(rt.hostToolDefinition('read'), undefined)
    assert.equal(grantIdentity(rt, 'dsh:tool:read'), undefined)
    rt.state.bots = { a: { id: 'a', name: 'A' } }
    rt.state.capabilities = { items: {}, globalToolGrants: {} }
    const rows = (await buildTeamCapabilities(rt)).items
    const row = rows.find(item => item.id === 'dsh:tool:read')
    assert.equal(row.globalEligible, false)
  } finally { await ctx.dispose() }
})
