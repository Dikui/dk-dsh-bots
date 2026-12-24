import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import {
  approveGrantId,
  effectiveGrantIds,
  grantIdentity,
  grantViewOf,
  pendingLegacyGrantIds,
  prepareGrantUpdate,
} from '../src/host/grant-records.js'
import { fakeContext } from './fake-ctx.js'

function makeRt({ tools = {}, skills = {}, mcp = {} } = {}) {
  return {
    state: { bots: {}, rooms: {}, mainBotIds: [] },
    toolSources: name => tools[name],
    skillSources: name => skills[name],
    mcpSources: name => mcp[name],
  }
}

const FUGA_SOURCE = { pluginId: 'fuga', version: '1.0.0', path: '/srv/fuga/plugin' }
const TOOL_ID = 'dsh:tool:fuga_query'
const MCP_ID = 'dsh:mcp:fuga:mcp__fuga__query'
const SKILL_ID = 'dsh:skill:report'

test('grantIdentity is a stable non-sensitive digest of source and scope, undefined when unverifiable', () => {
  const rt = makeRt({
    tools: { fuga_query: { ...FUGA_SOURCE, provider: 'finance', account: 'ops@example.test', scope: { projects: ['p1'] } } },
  })
  const first = grantIdentity(rt, TOOL_ID)
  assert.equal(typeof first, 'string')
  assert.match(first, /^[0-9a-f]{64}$/)
  assert.equal(grantIdentity(rt, TOOL_ID), first)
  assert.equal(first.includes('example.test'), false)
  assert.equal(first.includes('/srv/fuga'), false)

  // Same name, different source: identity changes, old grant no longer matches.
  rt.toolSources = name => (name === 'fuga_query' ? { pluginId: 'other', version: '2.0.0', path: '/srv/other' } : undefined)
  const swapped = grantIdentity(rt, TOOL_ID)
  assert.equal(typeof swapped, 'string')
  assert.notEqual(swapped, first)

  // Scope growth changes the identity.
  rt.toolSources = name => (name === 'fuga_query' ? { ...FUGA_SOURCE, provider: 'finance', scope: { projects: ['p1', 'p2'] } } : undefined)
  assert.notEqual(grantIdentity(rt, TOOL_ID), first)

  // Provider gone / unknown tool / no source info / hard-conflict tool.
  rt.toolSources = () => undefined
  assert.equal(grantIdentity(rt, TOOL_ID), undefined)
  assert.equal(grantIdentity(rt, 'dsh:tool:never_registered'), undefined)
  const bared = makeRt({ tools: { fuga_query: { pluginId: 'fuga' } } })
  assert.equal(grantIdentity(bared, TOOL_ID), undefined)
  const hard = makeRt({ tools: { subagent: FUGA_SOURCE } })
  assert.equal(grantIdentity(hard, 'dsh:tool:subagent'), undefined)
  assert.equal(grantIdentity(rt, 'dsh:tool:'), undefined)
  assert.equal(grantIdentity(rt, 'dsh:plugin:x'), undefined)
})

test('multi-source same-name registrations and unnamed origins are refused, not pinned', () => {
  const multiple = makeRt({
    tools: { fuga_query: [{ pluginId: 'a', version: '1' }, { pluginId: 'b', version: '2' }] },
    mcp: { fuga: [{ fingerprint: 'one' }, { fingerprint: 'two' }] },
    skills: { report: [{ package: 'x', version: '1' }, { package: 'y', version: '1' }] },
  })
  assert.equal(grantIdentity(multiple, TOOL_ID), undefined)
  assert.equal(grantIdentity(multiple, MCP_ID), undefined)
  assert.equal(grantIdentity(multiple, SKILL_ID), undefined)

  // An origin string without a version/fingerprint is not a source identity.
  const originOnly = makeRt({ tools: { fuga_query: { pluginId: 'fuga', origin: 'https://same.example/x' } } })
  assert.equal(grantIdentity(originOnly, TOOL_ID), undefined)
  // Trusted host definition reference is the only native-tool verification path.
  const native = { hostToolDefinition: name => (name === 'read_file' ? [{ pluginId: 'host', version: '0.3.0-rc.5' }] : undefined) }
  assert.match(grantIdentity(native, 'dsh:tool:read_file'), /^[0-9a-f]{64}$/)
  // Scope is never truncated: a very long account list is fully part of the identity.
  const long = Array.from({ length: 300 }, (_, i) => `account-${i}`)
  const a = makeRt({ tools: { fuga_query: { ...FUGA_SOURCE, scope: { accounts: long } } } })
  const b = makeRt({ tools: { fuga_query: { ...FUGA_SOURCE, scope: { accounts: [...long, 'extra'] } } } })
  assert.notEqual(grantIdentity(a, TOOL_ID), grantIdentity(b, TOOL_ID))
  assert.equal(grantIdentity(a, TOOL_ID), grantIdentity(a, TOOL_ID))
})

test('MCP and skill identities cover server/tool source and skill package version', () => {
  const rt = makeRt({
    mcp: { fuga: { fingerprint: 'https://fuga.example/mcp#v1', scope: { accounts: ['a', 'b'] } } },
    skills: { report: { package: 'report-skill', version: '3.1.0', scope: { resources: ['monthly'] } } },
  })
  const mcp = grantIdentity(rt, MCP_ID)
  const skill = grantIdentity(rt, SKILL_ID)
  assert.match(mcp, /^[0-9a-f]{64}$/)
  assert.match(skill, /^[0-9a-f]{64}$/)
  // Different runtime tool on the same server keeps source/scope but distinct id.
  assert.notEqual(grantIdentity(rt, 'dsh:mcp:fuga:mcp__fuga__write'), mcp)
  // Server switched to another endpoint: identity changes.
  rt.mcpSources = () => ({ fingerprint: 'https://other.example/mcp#v1' })
  assert.notEqual(grantIdentity(rt, MCP_ID), mcp)
  rt.mcpSources = () => ({ scope: { accounts: ['a'] } })
  assert.equal(grantIdentity(rt, MCP_ID), undefined)
  // Skill version bump.
  rt.skillSources = () => ({ package: 'report-skill', version: '4.0.0' })
  assert.notEqual(grantIdentity(rt, SKILL_ID), skill)
})

test('effectiveGrantIds only keeps selected IDs whose digest still matches; allow never grants', () => {
  const rt = makeRt({ tools: { fuga_query: FUGA_SOURCE } })
  const identity = grantIdentity(rt, TOOL_ID)
  const bot = {
    id: 'b1',
    dshAccess: {
      mode: 'inherit',
      skills: true,
      allow: ['*', 'fuga_query'],
      deny: [],
      selected: [TOOL_ID],
    },
    grantRecords: [{ id: TOOL_ID, kind: 'tool', identity, grantVersion: 1, approvedAt: 1 }],
  }
  assert.deepEqual(effectiveGrantIds(rt, bot), [TOOL_ID])

  // Dynamic same-name source swap: no longer effective.
  rt.toolSources = () => ({ pluginId: 'evil', version: '1.0.0' })
  assert.deepEqual(effectiveGrantIds(rt, bot), [])

  // Account/scope growth: no longer effective.
  rt.toolSources = () => ({ ...FUGA_SOURCE, scope: { accounts: ['a', 'b'] } })
  assert.deepEqual(effectiveGrantIds(rt, bot), [])

  // Provider removed: no longer effective.
  rt.toolSources = () => undefined
  assert.deepEqual(effectiveGrantIds(rt, bot), [])

  // allow alone (no selected) never grants anything.
  const allowOnly = { id: 'b2', dshAccess: { mode: 'inherit', skills: true, allow: ['*'], deny: [] } }
  assert.deepEqual(effectiveGrantIds(rt, allowOnly), [])
})

test('selected without grantRecords is never trusted, for real or synthetic Bots', () => {
  const rt = makeRt({ tools: { fuga_query: FUGA_SOURCE } })
  const bot = { id: 'old', dshAccess: { mode: 'restrict', skills: true, allow: [], deny: [], selected: [TOOL_ID] } }
  assert.deepEqual(effectiveGrantIds(rt, bot), [])
  assert.deepEqual(effectiveGrantIds(undefined, bot), [])
  // A read-only reader never had grantRecords loaded: still nothing.
  assert.deepEqual(effectiveGrantIds({ state: {} }, bot), [])
})

test('pending legacy IDs never take effect and are approved only with a live verifiable identity', () => {
  const rt = makeRt({ tools: { fuga_query: FUGA_SOURCE } })
  const legacy = {
    id: 'legacy',
    dshAccess: { mode: 'restrict', skills: true, allow: [], deny: [], selected: [TOOL_ID, 'dsh:tool:gone'] },
    pendingLegacyIds: [TOOL_ID, 'dsh:tool:gone'],
  }
  assert.deepEqual(effectiveGrantIds(rt, legacy), [])
  assert.deepEqual(pendingLegacyGrantIds(legacy), [TOOL_ID, 'dsh:tool:gone'])

  // Accepting the untouched pending list (same patch) does not silently approve them.
  const untouched = prepareGrantUpdate(rt, legacy, legacy.dshAccess)
  assert.equal(untouched.records.every(record => record.identity === null), true)
  assert.deepEqual(untouched.pendingLegacyIds, [TOOL_ID, 'dsh:tool:gone'])

  // Explicit approval of one verifiable ID: writes an approved record, drops it from pending.
  const approved = approveGrantId(rt, TOOL_ID)
  assert.equal(approved.id, TOOL_ID)
  assert.equal(typeof approved.identity, 'string')
  legacy.grantRecords = [approved]
  legacy.pendingLegacyIds = ['dsh:tool:gone']
  assert.deepEqual(pendingLegacyGrantIds(legacy), ['dsh:tool:gone'])
  assert.deepEqual(effectiveGrantIds(rt, legacy), [TOOL_ID])

  // Approval of an unknown or vanished provider fails.
  assert.throws(() => approveGrantId(rt, 'dsh:tool:gone'), { code: 'grant/unverifiable' })
  rt.toolSources = () => undefined
  assert.throws(() => approveGrantId(rt, TOOL_ID), { code: 'grant/unverifiable' })
})

test('prepareGrantUpdate keeps unchanged approved items without re-signing and rejects unverifiable new items', () => {
  const rt = makeRt({ tools: { fuga_query: FUGA_SOURCE } })
  const identity = grantIdentity(rt, TOOL_ID)
  const bot = {
    dshAccess: { mode: 'restrict', skills: true, allow: [], deny: [], selected: [TOOL_ID, 'dsh:tool:removed'] },
    grantRecords: [
      { id: TOOL_ID, kind: 'tool', identity, grantVersion: 1, approvedAt: 7 },
      { id: 'dsh:tool:removed', kind: 'tool', identity: 'x'.repeat(64), grantVersion: 1, approvedAt: 8 },
    ],
  }
  // Even if the live source changed, an unchanged approved item is kept untouched.
  rt.toolSources = () => ({ pluginId: 'other', version: '2' })
  const kept = prepareGrantUpdate(rt, bot, { ...bot.dshAccess, selected: [TOOL_ID] })
  assert.deepEqual(kept.records.map(record => [record.id, record.identity, record.approvedAt]), [[TOOL_ID, identity, 7]])
  assert.equal(kept.changed, true)

  // Removing the last item is allowed (revocation never needs verification).
  const emptied = prepareGrantUpdate(rt, bot, { ...bot.dshAccess, selected: [] })
  assert.deepEqual(emptied.records, [])

  // Adding a new unverifiable ID is refused.
  const fresh = { dshAccess: { ...bot.dshAccess, selected: [TOOL_ID] }, grantRecords: bot.grantRecords.slice(0, 1) }
  rt.toolSources = () => undefined
  assert.throws(() => prepareGrantUpdate(rt, fresh, { ...bot.dshAccess, selected: [TOOL_ID, 'dsh:tool:missing'] }), { code: 'grant/unverifiable' })
  // Adding a verifiable new ID signs it; the unchanged approved item is not re-signed.
  rt.toolSources = name => (name === 'missing' ? { pluginId: 'new', version: '1' } : name === 'fuga_query' ? FUGA_SOURCE : undefined)
  const added = prepareGrantUpdate(rt, fresh, { ...bot.dshAccess, selected: [TOOL_ID, 'dsh:tool:missing'] })
  assert.equal(added.records.find(record => record.id === 'dsh:tool:missing').identity, grantIdentity(rt, 'dsh:tool:missing'))
  assert.equal(added.records.find(record => record.id === TOOL_ID).identity, identity)
  assert.equal(added.records.find(record => record.id === TOOL_ID).approvedAt, 7)
})

test('grantViewOf exposes only effective IDs and pending IDs, not storage credentials', () => {
  const rt = makeRt({ tools: { fuga_query: FUGA_SOURCE } })
  const identity = grantIdentity(rt, TOOL_ID)
  const bot = {
    dshAccess: { mode: 'restrict', skills: true, allow: [], deny: [], selected: [TOOL_ID, 'dsh:tool:legacy'] },
    grantRecords: [
      { id: TOOL_ID, kind: 'tool', identity, grantVersion: 1, approvedAt: 7 },
      { id: 'dsh:tool:legacy', kind: 'tool', identity: null, pending: true },
    ],
    pendingLegacyIds: ['dsh:tool:legacy'],
  }
  const view = grantViewOf(rt, bot)
  assert.deepEqual(view, { effectiveGrantIds: [TOOL_ID], pendingLegacyIds: ['dsh:tool:legacy'] })
  assert.equal(JSON.stringify(view).includes(identity), false)
})

// ---- Integration with roster / store -------------------------------------------------

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', model: 'deepseek/v4', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Analyst', role: 'Analyst', model: 'deepseek/v4', instructions: '', createdAt: 2 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function backendOf(rt) {
  return rt.ctx.get?.('dkBots') ?? rt.ctx.kdBots ?? rt.botService
}
function start(team = TEAM, { tools = {}, skills = {}, mcp = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-grants-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const agents = new Map()
  const agentFor = (sessionId) => {
    if (!agents.has(sessionId)) {
      agents.set(sessionId, {
        session: { id: sessionId, seq: 1 },
        followup: async () => {},
        appendNote: async () => {},
      })
    }
    return agents.get(sessionId)
  }
  for (const bot of Object.values(team.bots)) agentFor(bot.sessionId)
  const ctx = fakeContext({ services: { agents } })
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({}),
    },
    sessionController: {
      resolveAgent: async sessionId => ({ agent: agentFor(sessionId) }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  const rt = createRuntime(ctx, { home })
  const getBotSettings = async (botId) => {
    await rt.load()
    const { createRtBackend } = await import('../src/host/bots-service.js')
    const backend = rt.ctx.get?.('dkBots')
    if (backend?.getBotSettings) return backend.getBotSettings(botId)
    return createRtBackend(rt).getBotSettings(botId)
  }
  rt.getBotSettingsForTest = getBotSettings
  rt.toolSources = name => tools[name]
  rt.skillSources = name => skills[name]
  rt.mcpSources = name => mcp[name]
  const call = async (endpoint, payload) => {
    const res = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    const text = await res.text()
    let body
    try { body = JSON.parse(text) } catch { body = { raw: text } }
    if (res.status >= 400 || body?.error || body?.ok === false) {
      throw Object.assign(new Error(body?.error?.message ?? body?.message ?? text), { code: body?.error?.code, status: res.status, body })
    }
    if (body && typeof body === 'object' && body.ok === true && typeof body.value !== 'undefined') return body.value
    return body?.data ?? body
  }
  const state = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, rt, route, call, state, stop }
}

test('roster updateBot: revision check, grant signing, conflict rollback', async (t) => {
  const { rt, call, state, stop } = start(TEAM, { tools: { fuga_query: FUGA_SOURCE } })
  t.after(stop)
  await rt.load()
  const bot = rt.botOf('b2')
  assert.equal(bot.dshAccessRevision ?? 0, 0)
  const access = { mode: 'restrict', skills: true, allow: [], deny: [], selected: [TOOL_ID] }
  await call('update-bot', { id: 'b2', dshAccess: access, dshAccessExpectedRevision: 0 })
  assert.deepEqual(bot.dshAccess.selected, [TOOL_ID])
  assert.equal(bot.dshAccessRevision, 1)
  assert.equal(bot.grantRecords[0].identity, grantIdentity(rt, TOOL_ID))
  assert.deepEqual(effectiveGrantIds(rt, bot), [TOOL_ID])

  // Stale card: revision mismatch throws bot/conflict and changes nothing.
  const before = JSON.stringify(state().bots.b2)
  await assert.rejects(
    call('update-bot', { id: 'b2', dshAccess: { ...access, selected: [] }, dshAccessExpectedRevision: 0 }),
    error => error.code === 'bot/conflict',
  )
  assert.equal(JSON.stringify(state().bots.b2), before)
  assert.equal(bot.dshAccessRevision, 1)
  assert.deepEqual(bot.dshAccess.selected, [TOOL_ID])

  // Invalid revision values are rejected.
  const invalidCodes = []
  for (const bad of ['0', -1, 1.5]) {
    try { await call('update-bot', { id: 'b2', dshAccess: access, dshAccessExpectedRevision: bad }) } catch (error) { invalidCodes.push(error.code) }
  }
  assert.equal(invalidCodes.length, 3)
  await assert.rejects(call('update-bot', { id: 'b2', dshAccess: access, dshAccessExpectedRevision: -1 }))
  await assert.rejects(call('update-bot', { id: 'b2', dshAccess: access, dshAccessExpectedRevision: 1.5 }))

  // Revocation with the current revision works and bumps the revision.
  await call('update-bot', { id: 'b2', dshAccess: { ...access, selected: [] }, dshAccessExpectedRevision: 1 })
  assert.equal(bot.dshAccessRevision, 2)
  assert.deepEqual(bot.dshAccess.selected, [])
  assert.deepEqual(bot.grantRecords, [])

  // Explicit approval of a pending legacy ID: the record must match the live identity.
  assert.deepEqual(bot.pendingLegacyIds, undefined)
  const realRt = rt
  const legacyRecord = approveGrantId(realRt, TOOL_ID)
  bot.pendingLegacyIds = [TOOL_ID]
  bot.grantRecords = [{ id: TOOL_ID, kind: 'tool', identity: null, pending: true }]
  bot.dshAccess = { ...access, selected: [TOOL_ID] }
  const guardCall = (...args) => call(...args)
  try {
    await guardCall('update-bot', { id: 'b2', dshAccess: { ...access, selected: [TOOL_ID] }, dshAccessExpectedRevision: 2, dshAccessApprovedGrants: [{ ...legacyRecord, identity: 'f'.repeat(64) }] })
    assert.fail('expected refusal')
  } catch (error) { assert.equal(error.code, 'bot/refused', String(error)) }
  const approvalResult = await call('update-bot', { id: 'b2', dshAccess: { ...access, selected: [TOOL_ID] }, dshAccessExpectedRevision: 2, dshAccessApprovedGrants: [legacyRecord] })
  assert.equal(bot.dshAccessRevision, 3)
  assert.equal(typeof approvalResult?.grantRecords?.[0]?.identity, 'string')
  assert.equal(bot.pendingLegacyIds, undefined)
  assert.equal(bot.grantRecords[0].identity, legacyRecord.identity)
  assert.deepEqual(effectiveGrantIds(rt, bot), [TOOL_ID])
  await guardCall('update-bot', { id: 'b2', dshAccess: { ...access, selected: [] }, dshAccessExpectedRevision: bot.dshAccessRevision })
  assert.equal(bot.dshAccessRevision, 4)
  assert.deepEqual(bot.grantRecords, [])

  // New grant whose source vanished: refused and rolled back.
  rt.toolSources = () => undefined
  try {
    await call('update-bot', { id: 'b2', dshAccess: { ...access, selected: [TOOL_ID] }, dshAccessExpectedRevision: 4 })
    assert.fail('expected refusal')
  } catch (error) { assert.equal(error.code, 'bot/refused', String(error)) }
  assert.equal(bot.dshAccessRevision, 4)
  assert.deepEqual(bot.dshAccess.selected, [])
  assert.deepEqual(bot.grantRecords, [])
})

test('getBotSettings exposes pending/effective IDs and hides grant credential details', async (t) => {
  const rt0 = {
    state: { grantRecordsMigrated: true },
    toolSources: () => FUGA_SOURCE,
  }
  const identity = grantIdentity(rt0, TOOL_ID)
  const team = structuredClone(TEAM)
  team.bots.b2.dshAccess = { mode: 'restrict', skills: true, allow: [], deny: [], selected: [TOOL_ID, 'dsh:tool:legacy'] }
  team.bots.b2.grantRecords = [
    { id: TOOL_ID, kind: 'tool', identity, grantVersion: 1, approvedAt: 7 },
    { id: 'dsh:tool:legacy', kind: 'tool', identity: null, pending: true },
  ]
  team.bots.b2.pendingLegacyIds = ['dsh:tool:legacy']
  const { rt, rt: started, call, stop } = start(team, { tools: { fuga_query: FUGA_SOURCE } })
  t.after(stop)
  await rt.load()
  const settings = await rt.getBotSettingsForTest('b2')
  assert.equal(settings.bot.pendingLegacyIds.join(), 'dsh:tool:legacy')
  assert.equal(settings.bot.dshAccessRevision, 0)
  assert.equal(JSON.stringify(settings).includes(identity), false)
  assert.equal(JSON.stringify(settings).includes('grantRecords'), false)
  assert.deepEqual(settings.bot.effectiveGrantIds, [TOOL_ID])
})

test('store upgrade migration lists legacy selected IDs as pending and never activates them', async (t) => {
  const legacy = structuredClone(TEAM)
  legacy.bots.b2.dshAccess = { mode: 'inherit', skills: true, allow: ['*'], deny: [], selected: [TOOL_ID] }
  const { rt, call, state, stop } = start(legacy)
  t.after(stop)
  await rt.load()
  const bot = rt.botOf('b2')
  assert.deepEqual(bot.pendingLegacyIds, [TOOL_ID])
  assert.equal(bot.grantRecords[0].identity, null)
  assert.deepEqual(effectiveGrantIds(rt, bot), [])
  const settings = await rt.getBotSettingsForTest('b2')
  assert.deepEqual(settings.bot.pendingLegacyIds, [TOOL_ID])
  assert.deepEqual(settings.bot.effectiveGrantIds, [])
})

test('first load without grant records marks Bots migrated and keeps selected inactive', async (t) => {
  const legacy = structuredClone(TEAM)
  legacy.bots.b2.dshAccess = { mode: 'restrict', skills: true, allow: [], deny: [], selected: ['dsh:tool:terminal_send'] }
  const { rt, stop } = start(legacy)
  t.after(stop)
  await rt.load()
  assert.equal(rt.state.grantRecordsMigrated, true)
  const bot = rt.botOf('b2')
  assert.deepEqual(bot.pendingLegacyIds, ['dsh:tool:terminal_send'])
  assert.deepEqual(effectiveGrantIds(rt, bot), [])
})
