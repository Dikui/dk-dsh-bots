import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { grantIdentity } from '../src/host/grant-records.js'
import { buildTeamCapabilities } from '../src/host/team-capabilities.js'

// Without TOOL_PACKAGES provenance gating, both native DSH tools and third-party
// plugin tools are grantable and team-allowlist-eligible, while hard-conflict
// tools stay blocked.
test('native and third-party host tools are grantable and allowlist-eligible without package manifests', async () => {
  const defs = [
    { name: 'todo_write', description: 'Todo', parameters: {} },
    { name: 'read', description: 'Read', parameters: {} },
    { name: 'bash', description: 'Bash', parameters: {} },
    { name: 'asset_catalog', description: 'Asset catalog plugin tool', parameters: {} },
    { name: 'subagent', description: 'Subagent', parameters: {} },
    { name: 'job_list', description: 'Jobs', parameters: {} },
    { name: 'session_search', description: 'Search sessions', parameters: {} },
    { name: 'ask_user_question', description: 'Blocking question', parameters: {} },
    { name: 'terminal_open', description: 'Open persistent terminal', parameters: {} },
    { name: 'terminal_send', description: 'Send to persistent terminal', parameters: {} },
  ]
  const ctx = fakeContext({ services: { tools: { getAll: () => defs } } })
  const rt = createRuntime(ctx, { home: '/tmp/does-not-exist-bots-v1', github: false, diagnosticsFile: false })
  try {
    for (const name of ['todo_write', 'read', 'bash', 'asset_catalog']) {
      assert.equal(grantIdentity(rt, `dsh:tool:${name}`), `dsh:tool:${name}`)
    }
    for (const name of ['subagent', 'session_search', 'ask_user_question', 'terminal_open', 'terminal_send', 'job_list', 'job_kill', 'job_output', 'mcp__docs__read']) {
      assert.equal(grantIdentity(rt, `dsh:tool:${name}`), undefined, name)
    }
    rt.state.bots = { a: { id: 'a', name: 'A' } }
    rt.state.capabilities = { items: {}, globalToolGrants: {} }
    const rows = (await buildTeamCapabilities(rt)).items
    for (const name of ['todo_write', 'read', 'bash', 'asset_catalog']) {
      const row = rows.find(item => item.id === `dsh:tool:${name}`)
      assert.equal(row.globalAllowed, false, name)
      assert.equal(row.globalEligible, true, name)
      assert.equal(row.globalIdentity, `dsh:tool:${name}`, name)
    }
    for (const name of ['subagent', 'session_search', 'ask_user_question', 'terminal_open', 'terminal_send']) {
      const row = rows.find(item => item.id === `dsh:tool:${name}`)
      assert.equal(row.globalEligible, false, name)
    }
    assert.equal(rows.find(item => item.id === 'dsh:tool:job_list'), undefined)
    rt.state.capabilities.globalToolGrants = { 'dsh:tool:terminal_open': 'dsh:tool:terminal_open' }
    assert.equal(rt.effectiveDshAccess(rt.state.bots.a).selected.includes('dsh:tool:terminal_open'), false)
    const { defaultNewBotDshAccess, defaultTeamGlobalToolIds } = await import('../src/host/bot-access-policy.js')
    assert.deepEqual(defaultNewBotDshAccess(rt).selected, [])
    const defaults = defaultTeamGlobalToolIds(rt)
    assert.equal(defaults.includes('dsh:tool:terminal_open'), false)
    assert.equal(defaults.includes('dsh:tool:terminal_send'), false)
    assert.equal(defaults.includes('dsh:tool:subagent'), false)
    assert.equal(defaults.includes('dsh:tool:asset_catalog'), false)
    assert.equal(defaults.includes('dsh:tool:read'), true)
    assert.equal(defaults.includes('dsh:tool:bash'), true)
  } finally { await ctx.dispose() }
})

test('global tool grants survive definition edits and legacy SHA-256 values', async () => {
  const def = { name: 'todo_write', description: 'Todo', parameters: {} }
  let live = [def]
  const ctx = fakeContext({ services: { tools: { getAll: () => live } } })
  const rt = createRuntime(ctx, { home: '/tmp/does-not-exist-bots-v1', github: false, diagnosticsFile: false })
  try {
    rt.state.bots = { a: { id: 'a', name: 'A' } }
    rt.state.capabilities = { items: {}, globalToolGrants: { 'dsh:tool:todo_write': 'dsh:tool:todo_write' } }
    assert.equal(rt.effectiveDshAccess(rt.state.bots.a).selected.includes('dsh:tool:todo_write'), true)
    live = [{ ...def, description: 'different definition' }]
    assert.equal(rt.effectiveDshAccess(rt.state.bots.a).selected.includes('dsh:tool:todo_write'), true)

    // Pre-existing v0.0.78 SHA-256 grant values remain effective without re-approval.
    rt.state.capabilities.globalToolGrants = { 'dsh:tool:todo_write': 'a'.repeat(64) }
    assert.equal(rt.effectiveDshAccess(rt.state.bots.a).selected.includes('dsh:tool:todo_write'), true)

    // Hard-conflict tools are never admitted even if manually placed in state.
    rt.state.capabilities.globalToolGrants = { 'dsh:tool:subagent': 'dsh:tool:subagent' }
    assert.equal(rt.effectiveDshAccess(rt.state.bots.a).selected.includes('dsh:tool:subagent'), false)

    // Invalid globalToolGrants values ("false", whitespace, mismatched IDs) never grant access.
    rt.state.capabilities.globalToolGrants = {
      'dsh:tool:todo_write': 'false',
      'dsh:tool:read': '   ',
      'dsh:tool:bash': 'dsh:tool:other',
      'dsh:tool:edit': true,
    }
    const effective = rt.effectiveDshAccess(rt.state.bots.a).selected
    assert.equal(effective.includes('dsh:tool:todo_write'), false)
    assert.equal(effective.includes('dsh:tool:read'), false)
    assert.equal(effective.includes('dsh:tool:bash'), false)
    assert.equal(effective.includes('dsh:tool:edit'), true)
  } finally { await ctx.dispose() }
})

test('team-paused default tool is omitted on new Bots and dsh:tool:mcp__* aliases are denied', async () => {
  const defs = [
    { name: 'read', description: 'Read', parameters: {} },
    { name: 'bash', description: 'Bash', parameters: {} },
    { name: 'mcp__docs__read', description: 'Docs read', parameters: {} },
  ]
  const ctx = fakeContext({ services: { tools: { getAll: () => defs } } })
  const rt = createRuntime(ctx, { home: '/tmp/does-not-exist-bots-v1', github: false, diagnosticsFile: false })
  try {
    rt.state.capabilities = { items: {}, disabledTools: ['bash'], globalToolGrants: {} }
    rt.state.bots = { a: { id: 'a', sessionId: 'a', name: 'A', dshAccess: { mode: 'restrict', skills: false, deny: [], allow: [], selected: ['dsh:tool:mcp__docs__read'] } } }
    assert.deepEqual(rt.botAccessPolicy.evaluateTool('a', 'mcp__docs__read').allow, false)
    const { defaultNewBotDshAccess, defaultTeamGlobalToolIds } = await import('../src/host/bot-access-policy.js')
    assert.deepEqual(defaultNewBotDshAccess(rt).selected, [])
    assert.deepEqual(defaultTeamGlobalToolIds(rt), ['dsh:tool:read'])
  } finally { await ctx.dispose() }
})
