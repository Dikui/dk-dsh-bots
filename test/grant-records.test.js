import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

test('grantIdentity returns canonical ID for valid non-conflict items and undefined for conflicts or invalid IDs', () => {
  const rt = makeRt({
    tools: { fuga_query: { ...FUGA_SOURCE, provider: 'finance', account: 'ops@example.test', scope: { projects: ['p1'] } } },
  })
  assert.equal(grantIdentity(rt, TOOL_ID), TOOL_ID)
  assert.equal(grantIdentity(undefined, TOOL_ID), TOOL_ID)
  assert.equal(grantIdentity(rt, 'dsh:tool:never_registered'), 'dsh:tool:never_registered')
  assert.equal(grantIdentity(rt, 'dsh:tool:subagent'), undefined)
  assert.equal(grantIdentity(rt, 'dsh:tool:subagent_fork'), undefined)
  assert.equal(grantIdentity(rt, 'dsh:tool:ask_user_question'), undefined)
  assert.equal(grantIdentity(rt, 'dsh:tool:'), undefined)
  assert.equal(grantIdentity(rt, 'dsh:plugin:x'), undefined)
  assert.equal(grantIdentity(rt, MCP_ID), MCP_ID)
  assert.equal(grantIdentity(rt, SKILL_ID), SKILL_ID)
})

test('source changes and missing host sources never invalidate grants', () => {
  const rt = makeRt({ tools: {}, skills: {}, mcp: {} })
  assert.equal(grantIdentity(rt, TOOL_ID), TOOL_ID)
  assert.equal(grantIdentity(rt, MCP_ID), MCP_ID)
  assert.equal(grantIdentity(rt, SKILL_ID), SKILL_ID)
  assert.equal(grantIdentity({ hostToolDefinition: () => undefined }, 'dsh:tool:read_file'), 'dsh:tool:read_file')
})

test('effectiveGrantIds honors explicit selected IDs without provenance checks; allow and conflicts never grant', () => {
  const rt = makeRt({ tools: {} })
  const bot = {
    id: 'b1',
    dshAccess: {
      mode: 'inherit',
      skills: true,
      allow: ['*', 'fuga_query'],
      deny: [],
      selected: [TOOL_ID, 'dsh:tool:subagent'],
    },
  }
  assert.deepEqual(effectiveGrantIds(rt, bot), [TOOL_ID])
  assert.deepEqual(effectiveGrantIds(undefined, bot), [TOOL_ID])

  // allow alone (no selected) never grants anything.
  const allowOnly = { id: 'b2', dshAccess: { mode: 'inherit', skills: true, allow: ['*'], deny: [] } }
  assert.deepEqual(effectiveGrantIds(rt, allowOnly), [])
})

test('pendingLegacyGrantIds always returns empty and approveGrantId signs non-conflict IDs', () => {
  const rt = makeRt()
  const legacy = {
    id: 'legacy',
    dshAccess: { mode: 'restrict', skills: true, allow: [], deny: [], selected: [TOOL_ID, 'dsh:tool:gone'] },
    pendingLegacyIds: [TOOL_ID, 'dsh:tool:gone'],
  }
  assert.deepEqual(pendingLegacyGrantIds(legacy), [])
  assert.deepEqual(effectiveGrantIds(rt, legacy), [TOOL_ID, 'dsh:tool:gone'])

  const approved = approveGrantId(rt, TOOL_ID)
  assert.equal(approved.id, TOOL_ID)
  assert.equal(approved.identity, TOOL_ID)
  assert.throws(() => approveGrantId(rt, 'dsh:tool:subagent'), { code: 'grant/invalid' })
  assert.throws(() => approveGrantId(rt, 'dsh:plugin:foo'), { code: 'grant/invalid' })
})

test('prepareGrantUpdate preserves approvedAt, upgrades pending records, and rejects hard conflicts', () => {
  const rt = makeRt()
  const bot = {
    dshAccess: { mode: 'restrict', skills: true, allow: [], deny: [], selected: [TOOL_ID, 'dsh:tool:removed'] },
    grantRecords: [
      { id: TOOL_ID, kind: 'tool', identity: 'a'.repeat(64), grantVersion: 1, approvedAt: 7 },
      { id: 'dsh:tool:removed', kind: 'tool', identity: null, pending: true },
    ],
    pendingLegacyIds: ['dsh:tool:removed'],
  }
  const kept = prepareGrantUpdate(rt, bot, { ...bot.dshAccess, selected: [TOOL_ID] })
  assert.deepEqual(kept.records.map(record => [record.id, record.identity, record.approvedAt]), [[TOOL_ID, TOOL_ID, 7]])
  assert.deepEqual(kept.pendingLegacyIds, [])
  assert.equal(kept.changed, true)

  const emptied = prepareGrantUpdate(rt, bot, { ...bot.dshAccess, selected: [] })
  assert.deepEqual(emptied.records, [])

  assert.throws(() => prepareGrantUpdate(rt, bot, { ...bot.dshAccess, selected: [TOOL_ID, 'dsh:tool:subagent'] }), { code: 'grant/unverifiable' })

  const added = prepareGrantUpdate(rt, { dshAccess: { ...bot.dshAccess, selected: [TOOL_ID] }, grantRecords: kept.records }, { ...bot.dshAccess, selected: [TOOL_ID, 'dsh:tool:missing'] })
  assert.equal(added.records.find(record => record.id === 'dsh:tool:missing').identity, 'dsh:tool:missing')
  assert.equal(added.records.find(record => record.id === TOOL_ID).approvedAt, 7)
})

test('grantViewOf exposes effective IDs and no pendingLegacyIds', () => {
  const rt = makeRt()
  const bot = {
    dshAccess: { mode: 'restrict', skills: true, allow: [], deny: [], selected: [TOOL_ID, 'dsh:tool:legacy'] },
    grantRecords: [
      { id: TOOL_ID, kind: 'tool', identity: 'a'.repeat(64), grantVersion: 1, approvedAt: 7 },
      { id: 'dsh:tool:legacy', kind: 'tool', identity: null, pending: true },
    ],
    pendingLegacyIds: ['dsh:tool:legacy'],
  }
  const view = grantViewOf(rt, bot)
  assert.deepEqual(view, { effectiveGrantIds: [TOOL_ID, 'dsh:tool:legacy'], pendingLegacyIds: [] })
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
  return rt.ctx.get?.('dkBots') ?? rt.ctx.dkBots ?? rt.botService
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
      create: async (request) => {
        const id = `created-${agents.size + 1}`
        agentFor(id)
        return { id, header: request?.cwd ? { cwd: request.cwd } : {} }
      },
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

  // New hard-conflict grant is refused and rolled back.
  try {
    await call('update-bot', { id: 'b2', dshAccess: { ...access, selected: ['dsh:tool:subagent'] }, dshAccessExpectedRevision: 4 })
    assert.fail('expected refusal')
  } catch (error) { assert.equal(error.code, 'bot/refused', String(error)) }
  assert.equal(bot.dshAccessRevision, 4)
  assert.deepEqual(bot.dshAccess.selected, [])
  assert.deepEqual(bot.grantRecords, [])
})

test('getBotSettings exposes effective IDs with no pendingLegacyIds and hides grant credential details', async (t) => {
  const team = structuredClone(TEAM)
  team.bots.b2.dshAccess = { mode: 'restrict', skills: true, allow: [], deny: [], selected: [TOOL_ID, 'dsh:tool:legacy'] }
  team.bots.b2.grantRecords = [
    { id: TOOL_ID, kind: 'tool', identity: 'a'.repeat(64), grantVersion: 1, approvedAt: 7 },
    { id: 'dsh:tool:legacy', kind: 'tool', identity: null, pending: true },
  ]
  team.bots.b2.pendingLegacyIds = ['dsh:tool:legacy']
  const { rt, stop } = start(team, { tools: { fuga_query: FUGA_SOURCE } })
  t.after(stop)
  await rt.load()
  const settings = await rt.getBotSettingsForTest('b2')
  assert.deepEqual(settings.bot.pendingLegacyIds, [])
  assert.equal(settings.bot.dshAccessRevision, 0)
  assert.equal(JSON.stringify(settings).includes('grantRecords'), false)
  assert.deepEqual(settings.bot.effectiveGrantIds, [TOOL_ID, 'dsh:tool:legacy'])
})

test('store upgrade migration heals pending legacy records and drops pendingLegacyIds', async (t) => {
  const legacy = structuredClone(TEAM)
  legacy.grantRecordsMigrated = true
  // Legacy conflict IDs, MCP tool aliases, invalid globalToolGrants values, and
  // unselected incomplete grantRecords are cleaned up; pending SHA-256 approval
  // cards migrate cleanly to canonical IDs.
  legacy.capabilities = {
    items: {},
    globalToolGrants: {
      'dsh:tool:read': 'false',
      'dsh:tool:bash': '   ',
      'dsh:tool:edit': 'dsh:tool:other',
      'dsh:tool:write': true,
      'dsh:tool:grep': 'b'.repeat(64),
      'dsh:tool:job_list': true,
    },
  }
  legacy.bots.b2.dshAccess = {
    mode: 'restrict', skills: true, allow: [], deny: [],
    selected: ['dsh:tool:asset_catalog', 'dsh:skill:asset-manager', 'dsh:tool:session_search', 'dsh:tool:job_list', 'dsh:tool:mcp__docs__read'],
  }
  legacy.bots.b2.grantRecords = [
    { id: 'dsh:tool:asset_catalog', kind: 'tool', identity: null, pending: true },
    { id: 'dsh:skill:asset-manager', kind: 'skill', identity: null, pending: true },
    { id: 'dsh:tool:removed', kind: 'tool', identity: null, pending: true },
    { id: 'dsh:tool:stray' },
  ]
  legacy.configProposals = {
    b2: [{
      id: 'card-legacy-sha', botId: 'b2', requestedBy: 'b2', sessionId: 'b2', kind: 'access', status: 'pending',
      createdAt: 1, expiresAt: Date.now() + 60_000, revision: 0, version: 1,
      accessItems: [{ id: 'ai_1', capability: 'dsh:tool:asset_search', label: 'asset_search', kind: 'tool', state: 'pending', identity: 'c'.repeat(64) }],
    }],
  }
  const { rt, call, stop } = start(legacy)
  t.after(stop)
  await rt.load()
  assert.equal(rt.state.grantRecordsMigrated, undefined)
  assert.deepEqual(rt.state.capabilities.globalToolGrants, {
    'dsh:tool:write': true,
    'dsh:tool:grep': 'b'.repeat(64),
  })
  const bot = rt.botOf('b2')
  assert.equal(bot.pendingLegacyIds, undefined)
  assert.deepEqual(bot.dshAccess.selected, [
    'dsh:tool:asset_catalog',
    'dsh:skill:asset-manager',
    'dsh:mcp:docs:mcp__docs__read',
  ])
  assert.deepEqual(bot.grantRecords.map(r => [r.id, r.identity]), [
    ['dsh:tool:asset_catalog', 'dsh:tool:asset_catalog'],
    ['dsh:skill:asset-manager', 'dsh:skill:asset-manager'],
  ])
  assert.equal(rt.state.configProposals.b2[0].accessItems[0].identity, 'dsh:tool:asset_search')
  assert.deepEqual(effectiveGrantIds(rt, bot), [
    'dsh:tool:asset_catalog',
    'dsh:skill:asset-manager',
    'dsh:mcp:docs:mcp__docs__read',
  ])
  // Subsequent unrelated updateBot succeeds because legacy session_search/job_list were stripped.
  await call('update-bot', { id: 'b2', dshAccess: { ...bot.dshAccess }, dshAccessExpectedRevision: 0 })
  assert.equal(bot.dshAccessRevision, 1)
  const settings = await rt.getBotSettingsForTest('b2')
  assert.deepEqual(settings.bot.pendingLegacyIds, [])
  assert.deepEqual(settings.bot.effectiveGrantIds, [
    'dsh:tool:asset_catalog',
    'dsh:skill:asset-manager',
    'dsh:mcp:docs:mcp__docs__read',
  ])
})

test('createBot auto-selects live default DSH tools when dshAccess is omitted and honors explicit overrides', async (t) => {
  const { ctx, rt, stop } = start(TEAM)
  t.after(stop)
  ctx.tools.getAll = () => [
    { name: 'read', description: 'Read' },
    { name: 'bash', description: 'Bash' },
    { name: 'asset_catalog', description: 'Third-party' },
    { name: 'subagent', description: 'Hard conflict' },
    { name: 'job_list', description: 'Hard conflict' },
    { name: 'schedule_create', description: 'Managed' },
    { name: 'skill', description: 'Managed' },
  ]
  await rt.load()
  const botDefault = await rt.createBot({ name: 'Default Tools Bot', role: 'Helper', model: 'deepseek/v4' })
  assert.deepEqual(botDefault.dshAccess.selected, ['dsh:tool:read', 'dsh:tool:bash'])
  assert.deepEqual(effectiveGrantIds(rt, botDefault), ['dsh:tool:read', 'dsh:tool:bash'])

  const botEmpty = await rt.createBot({
    name: 'Empty Tools Bot',
    role: 'Helper',
    model: 'deepseek/v4',
    dshAccess: { mode: 'restrict', skills: false, deny: [], allow: [], selected: [] },
  })
  assert.deepEqual(botEmpty.dshAccess.selected, [])

  const botEdge = await rt.createBot({
    name: 'Edge Bot',
    role: 'Helper',
    model: 'deepseek/v4',
    dshAccess: { mode: 'restrict', skills: false, deny: ['*'] },
  })
  assert.equal(botEdge.dshAccess.selected, undefined)
  assert.deepEqual(effectiveGrantIds(rt, botEdge), [])
  assert.deepEqual(botEdge.dshAccess.deny, ['*'])
})

function startAt(home, { tools = [] } = {}) {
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
  const raw = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  for (const bot of Object.values(raw.bots ?? {})) agentFor(bot.sessionId)
  const ctx = fakeContext({ services: { agents } })
  let liveTools = tools
  ctx.tools.getAll = () => liveTools
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({}),
    },
    sessionController: {
      create: async (request) => {
        const id = `created-${agents.size + 1}`
        agentFor(id)
        return { id, header: request?.cwd ? { cwd: request.cwd } : {} }
      },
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
  const setLiveTools = (next) => { liveTools = next }
  const emitToolsChange = async () => {
    for (const listener of ctx.listeners.get('tools/change') ?? []) {
      await listener()
    }
  }
  const stop = async () => { await ctx.dispose() }
  return { ctx, rt, call, state, setLiveTools, emitToolsChange, stop }
}

test('one-time upgrade migration seeds live non-paused default DSH tools into existing non-Edge Bots without bounce-back', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-default-seed-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const team = structuredClone(TEAM)
  team.capabilities = { items: {}, disabledTools: ['todo_write'] }
  team.bots.m1.dshAccess = { mode: 'inherit', skills: true, allow: [], deny: [] }
  team.bots.b2.dshAccess = { mode: 'restrict', skills: true, allow: [], deny: ['bash'], selected: ['dsh:tool:asset_catalog'] }
  team.bots.b2.grantRecords = [{ id: 'dsh:tool:asset_catalog', kind: 'tool', identity: null, pending: true }]
  team.bots.edge = {
    id: 'edge', sessionId: 'edge', name: 'Edge', role: 'Edge', model: 'deepseek/v4', instructions: '', createdAt: 3,
    dshAccess: { mode: 'restrict', skills: false, allow: [], deny: ['*'] },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const liveTools = [
    { name: 'read', description: 'Read' },
    { name: 'write', description: 'Write' },
    { name: 'bash', description: 'Bash' },
    { name: 'todo_write', description: 'Todo' },
  ]
  const first = startAt(home, { tools: liveTools })
  await first.rt.load()
  assert.equal(first.rt.state.defaultDshToolsSeeded, true)
  assert.equal(first.state().defaultDshToolsSeeded, true)

  const m1 = first.rt.botOf('m1')
  assert.equal(m1.dshAccess.mode, 'restrict')
  assert.deepEqual(m1.dshAccess.selected, ['dsh:tool:read', 'dsh:tool:write', 'dsh:tool:bash'])
  assert.deepEqual(effectiveGrantIds(first.rt, m1), ['dsh:tool:read', 'dsh:tool:write', 'dsh:tool:bash'])

  const b2 = first.rt.botOf('b2')
  assert.deepEqual(b2.dshAccess.selected, ['dsh:tool:asset_catalog', 'dsh:tool:read', 'dsh:tool:write'])
  assert.deepEqual(b2.grantRecords.map(r => [r.id, r.identity]), [
    ['dsh:tool:asset_catalog', 'dsh:tool:asset_catalog'],
    ['dsh:tool:read', 'dsh:tool:read'],
    ['dsh:tool:write', 'dsh:tool:write'],
  ])

  const edge = first.rt.botOf('edge')
  assert.deepEqual(edge.dshAccess.deny, ['*'])
  assert.equal(edge.dshAccess.selected, undefined)
  assert.deepEqual(effectiveGrantIds(first.rt, edge), [])

  // Remove write from m1, reload fresh runtime on the same state.json, confirm no bounce-back.
  await first.call('update-bot', {
    id: 'm1',
    dshAccess: { ...m1.dshAccess, selected: ['dsh:tool:read', 'dsh:tool:bash'] },
    dshAccessExpectedRevision: m1.dshAccessRevision ?? 0,
  })
  await first.stop()

  const second = startAt(home, { tools: liveTools })
  t.after(second.stop)
  await second.rt.load()
  assert.equal(second.rt.state.defaultDshToolsSeeded, true)
  assert.deepEqual(second.rt.botOf('m1').dshAccess.selected, ['dsh:tool:read', 'dsh:tool:bash'])
})

test('late tools/change registration seeds existing Bots once tools appear', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-default-seed-late-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const team = structuredClone(TEAM)
  team.bots.m1.dshAccess = { mode: 'inherit', skills: true, allow: [], deny: [] }
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const run = startAt(home, { tools: [] })
  t.after(run.stop)
  await run.rt.load()
  assert.equal(run.rt.state.defaultDshToolsSeeded, undefined)
  assert.equal(run.rt.botOf('m1').dshAccess.selected, undefined)

  run.setLiveTools([{ name: 'read', description: 'Read' }])
  await run.emitToolsChange()
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(run.rt.state.defaultDshToolsSeeded, true)
  assert.deepEqual(run.rt.botOf('m1').dshAccess.selected, ['dsh:tool:read'])
  assert.equal(run.state().defaultDshToolsSeeded, true)
  assert.deepEqual(run.state().bots.m1.dshAccess.selected, ['dsh:tool:read'])
})
