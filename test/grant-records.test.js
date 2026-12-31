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
import { effectiveDshAccess, evaluateTool } from '../src/host/bot-access-policy.js'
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

function start(team = TEAM, { tools = {}, skills = {}, mcp = {}, liveTools } = {}) {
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
  if (Array.isArray(liveTools)) ctx.tools.getAll = () => liveTools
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
        return { sessionId: id, id, header: request?.cwd ? { cwd: request.cwd } : {} }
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
      'dsh:tool:terminal_open': 'dsh:tool:terminal_open',
    },
  }
  legacy.bots.b2.dshAccess = {
    mode: 'restrict', skills: true, allow: [], deny: [],
    selected: ['dsh:tool:asset_catalog', 'dsh:skill:asset-manager', 'dsh:tool:session_search', 'dsh:tool:job_list', 'dsh:tool:terminal_open', 'dsh:tool:mcp__docs__read'],
  }
  legacy.bots.b2.grantRecords = [
    { id: 'dsh:tool:asset_catalog', kind: 'tool', identity: null, pending: true },
    { id: 'dsh:skill:asset-manager', kind: 'skill', identity: null, pending: true },
    { id: 'dsh:tool:terminal_open', kind: 'tool', identity: 'dsh:tool:terminal_open', grantVersion: 1, approvedAt: 1 },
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

test('createBot leaves per-Bot selected empty while inheriting live team default DSH tools', async (t) => {
  const liveTools = [
    { name: 'read', description: 'Read' },
    { name: 'bash', description: 'Bash' },
    { name: 'terminal_open', description: 'Open terminal' },
    { name: 'terminal_send', description: 'Send terminal' },
    { name: 'asset_catalog', description: 'Third-party' },
    { name: 'subagent', description: 'Hard conflict' },
    { name: 'job_list', description: 'Hard conflict' },
    { name: 'schedule_create', description: 'Managed' },
    { name: 'skill', description: 'Managed' },
  ]
  const { rt, call, stop } = start(TEAM, { liveTools })
  t.after(stop)
  await rt.load()
  assert.deepEqual(rt.state.capabilities.globalToolGrants, {
    'dsh:tool:read': 'dsh:tool:read',
    'dsh:tool:bash': 'dsh:tool:bash',
  })
  assert.equal(rt.state.capabilities.globalToolGrants['dsh:tool:terminal_open'], undefined)
  assert.equal(rt.state.capabilities.globalToolGrants['dsh:tool:terminal_send'], undefined)
  assert.equal(rt.state.capabilities.globalToolGrants['dsh:tool:asset_catalog'], undefined)
  assert.equal(rt.state.capabilities.globalToolGrants['dsh:tool:subagent'], undefined)
  assert.equal(rt.state.capabilities.globalToolGrants['dsh:tool:job_list'], undefined)

  const botDefault = await rt.createBot({ name: 'Default Tools Bot', role: 'Helper', model: 'deepseek/v4' })
  assert.deepEqual(botDefault.dshAccess.selected, [])
  assert.deepEqual(effectiveGrantIds(rt, botDefault), [])
  assert.deepEqual(effectiveDshAccess(rt, botDefault).selected, ['dsh:tool:read', 'dsh:tool:bash'])

  await call('team-capability-allowlist', { id: 'dsh:tool:bash', enabled: false })
  assert.deepEqual(effectiveDshAccess(rt, botDefault).selected, ['dsh:tool:read'])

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
  assert.deepEqual(botEdge.dshAccess.selected, [])
  assert.deepEqual(effectiveGrantIds(rt, botEdge), [])
  assert.deepEqual(botEdge.dshAccess.deny, ['*'])
  assert.equal(evaluateTool(rt, botEdge.id, 'read').allow, false)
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
        return { sessionId: id, id, header: request?.cwd ? { cwd: request.cwd } : {} }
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

test('one-time upgrade migration seeds globalToolGrants for pre-v0.0.81 and v0.0.81-v0.0.87 teams without bounce-back', async (t) => {
  const liveTools = [
    { name: 'read', description: 'Read' },
    { name: 'write', description: 'Write' },
    { name: 'bash', description: 'Bash' },
    { name: 'todo_write', description: 'Todo' },
  ]

  // (a) Pre-v0.0.81 team (defaultDshToolsSeeded absent)
  const homeA = mkdtempSync(join(tmpdir(), 'ds-bot-default-seed-pre81-'))
  t.after(() => rmSync(homeA, { recursive: true, force: true, maxRetries: 5 }))
  const teamA = structuredClone(TEAM)
  teamA.capabilities = { items: {}, disabledTools: ['todo_write'] }
  teamA.bots.m1.dshAccess = { mode: 'inherit', skills: true, allow: [], deny: [] }
  teamA.bots.b2.dshAccess = { mode: 'restrict', skills: true, allow: [], deny: ['bash'], selected: ['dsh:tool:asset_catalog'] }
  teamA.bots.b2.grantRecords = [{ id: 'dsh:tool:asset_catalog', kind: 'tool', identity: null, pending: true }]
  teamA.bots.edge = {
    id: 'edge', sessionId: 'edge', name: 'Edge', role: 'Edge', model: 'deepseek/v4', instructions: '', createdAt: 3,
    dshAccess: { mode: 'restrict', skills: false, allow: [], deny: ['*'] },
  }
  writeFileSync(join(homeA, 'state.json'), JSON.stringify(teamA))

  const first = startAt(homeA, { tools: liveTools })
  await first.rt.load()
  assert.equal(first.rt.state.globalToolGrantsSeeded, true)
  assert.equal(first.rt.state.defaultDshToolsSeeded, true)
  assert.equal(first.state().globalToolGrantsSeeded, true)
  assert.deepEqual(first.rt.state.capabilities.globalToolGrants, {
    'dsh:tool:read': 'dsh:tool:read',
    'dsh:tool:write': 'dsh:tool:write',
    'dsh:tool:bash': 'dsh:tool:bash',
  })

  const m1 = first.rt.botOf('m1')
  assert.equal(m1.dshAccess.mode, 'restrict')
  assert.deepEqual(m1.dshAccess.selected, [])
  // Chief strips write/bash (Ticket 02) while retaining non-blocked read from the pool.
  assert.deepEqual(effectiveDshAccess(first.rt, m1).selected, ['dsh:tool:read'])

  const b2 = first.rt.botOf('b2')
  assert.deepEqual(b2.dshAccess.deny, ['bash'])
  assert.deepEqual(b2.dshAccess.selected, ['dsh:tool:asset_catalog'])
  assert.deepEqual(b2.grantRecords.map(r => [r.id, r.identity]), [
    ['dsh:tool:asset_catalog', 'dsh:tool:asset_catalog'],
  ])
  assert.equal(evaluateTool(first.rt, 'b2', 'bash').allow, false)

  const edge = first.rt.botOf('edge')
  assert.deepEqual(edge.dshAccess.deny, ['*'])
  assert.deepEqual(edge.dshAccess.selected, [])
  assert.deepEqual(effectiveGrantIds(first.rt, edge), [])
  assert.equal(evaluateTool(first.rt, 'edge', 'read').allow, false)

  // Removing write from globalToolGrants immediately revokes write from both m1 and b2 without bounce-back.
  await first.call('team-capability-allowlist', { id: 'dsh:tool:write', enabled: false })
  assert.equal(evaluateTool(first.rt, 'm1', 'write').allow, false)
  assert.equal(evaluateTool(first.rt, 'b2', 'write').allow, false)
  await first.stop()

  const second = startAt(homeA, { tools: liveTools })
  t.after(second.stop)
  await second.rt.load()
  assert.equal(second.rt.state.globalToolGrantsSeeded, true)
  assert.equal(second.rt.state.capabilities.globalToolGrants['dsh:tool:write'], undefined)
  assert.equal(evaluateTool(second.rt, 'm1', 'write').allow, false)
  assert.equal(evaluateTool(second.rt, 'b2', 'write').allow, false)

  // (b) v0.0.81-v0.0.87 team (defaultDshToolsSeeded: true, globalToolGrantsSeeded absent)
  const homeB = mkdtempSync(join(tmpdir(), 'ds-bot-default-seed-81to87-'))
  t.after(() => rmSync(homeB, { recursive: true, force: true, maxRetries: 5 }))
  const teamB = structuredClone(TEAM)
  teamB.defaultDshToolsSeeded = true
  teamB.capabilities = { items: {}, disabledTools: ['todo_write'] }
  // m1 previously opted out of write (absent from selected) and holds custom asset_catalog.
  teamB.bots.m1.dshAccess = {
    mode: 'restrict', skills: true, allow: [], deny: [],
    selected: ['dsh:tool:read', 'dsh:tool:bash', 'dsh:tool:asset_catalog'],
  }
  teamB.bots.m1.grantRecords = [
    { id: 'dsh:tool:read', kind: 'tool', identity: 'dsh:tool:read', grantVersion: 1, approvedAt: 1 },
    { id: 'dsh:tool:bash', kind: 'tool', identity: 'dsh:tool:bash', grantVersion: 1, approvedAt: 1 },
    { id: 'dsh:tool:asset_catalog', kind: 'tool', identity: 'dsh:tool:asset_catalog', grantVersion: 1, approvedAt: 1 },
  ]
  writeFileSync(join(homeB, 'state.json'), JSON.stringify(teamB))

  const third = startAt(homeB, { tools: liveTools })
  t.after(third.stop)
  await third.rt.load()
  assert.equal(third.rt.state.globalToolGrantsSeeded, true)
  assert.deepEqual(third.rt.state.capabilities.globalToolGrants, {
    'dsh:tool:read': 'dsh:tool:read',
    'dsh:tool:write': 'dsh:tool:write',
    'dsh:tool:bash': 'dsh:tool:bash',
  })
  const m1B = third.rt.botOf('m1')
  assert.deepEqual(m1B.dshAccess.selected, ['dsh:tool:asset_catalog'])
  assert.deepEqual(m1B.grantRecords.map(r => r.id), ['dsh:tool:asset_catalog'])
  assert.deepEqual(m1B.dshAccess.deny, ['write'])
  assert.equal(evaluateTool(third.rt, 'm1', 'write').allow, false)
  assert.equal(evaluateTool(third.rt, 'm1', 'read').allow, true)
  // Chief m1 is always blocked from bash (Ticket 02).
  assert.equal(evaluateTool(third.rt, 'm1', 'bash').allow, false)

  await third.call('team-capability-allowlist', { id: 'dsh:tool:bash', enabled: false })
  assert.equal(evaluateTool(third.rt, 'm1', 'bash').allow, false)
  const newcomer = await third.rt.createBot({ name: 'New', role: 'Helper', model: 'deepseek/v4' })
  assert.equal(evaluateTool(third.rt, newcomer.id, 'bash').allow, false)
  third.setLiveTools([...liveTools, { name: 'grep' }])
  await third.emitToolsChange()
  await t.waitFor(() => assert.equal(third.rt.state.capabilities.globalToolGrants['dsh:tool:grep'], 'dsh:tool:grep'))
  // Legacy migration explicitly added `grep` to m1's dshAccess.deny, which still wins even for Chief; newcomer gets it via globalToolGrants.
  assert.equal(evaluateTool(third.rt, 'm1', 'grep').allow, false)
  assert.equal(evaluateTool(third.rt, newcomer.id, 'grep').allow, true)
})

test('late tools/change registration seeds globalToolGrants once tools appear', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-default-seed-late-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const team = structuredClone(TEAM)
  team.bots.m1.dshAccess = { mode: 'inherit', skills: true, allow: [], deny: [] }
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const run = startAt(home, { tools: [] })
  t.after(run.stop)
  await run.rt.load()
  assert.equal(run.rt.state.globalToolGrantsSeeded, undefined)
  assert.equal(run.rt.state.defaultDshToolsSeeded, undefined)
  assert.deepEqual(run.rt.botOf('m1').dshAccess.selected, [])

  run.setLiveTools([{ name: 'read', description: 'Read' }])
  await run.emitToolsChange()
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(run.rt.state.globalToolGrantsSeeded, true)
  assert.equal(run.rt.state.capabilities.globalToolGrants['dsh:tool:read'], 'dsh:tool:read')
  assert.deepEqual(run.rt.botOf('m1').dshAccess.selected, [])
  assert.deepEqual(effectiveDshAccess(run.rt, run.rt.botOf('m1')).selected, ['dsh:tool:read'])
  assert.equal(run.state().globalToolGrantsSeeded, true)
  assert.equal(run.state().capabilities.globalToolGrants['dsh:tool:read'], 'dsh:tool:read')
  assert.deepEqual(run.state().bots.m1.dshAccess.selected, [])
})

test('legacy completed allowlists without per-tool history never infer new grants from missing entries', async t => {
  const { rt, stop } = start({ ...TEAM, globalToolGrantsSeeded: true, capabilities: { items: {}, globalToolGrants: { 'dsh:tool:read': 'dsh:tool:read' } } },
    { liveTools: [{ name: 'read' }, { name: 'bash' }] })
  t.after(stop)
  await rt.load()
  assert.deepEqual(rt.state.capabilities.globalToolGrants, { 'dsh:tool:read': 'dsh:tool:read' })
})

test('legacy roster is fixed before the first default registers, even across a restart', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-legacy-late-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const team = structuredClone(TEAM)
  team.defaultDshToolsSeeded = true
  team.bots.m1.dshAccess = { mode: 'restrict', selected: [] }
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const first = startAt(home, { tools: [] })
  let newcomer
  try {
    await first.rt.load()
    newcomer = await first.rt.createBot({ name: 'Early', role: 'Helper', model: 'deepseek/v4' })
  } finally { await first.stop() }
  const second = startAt(home, { tools: [{ name: 'read' }] })
  t.after(second.stop)
  await second.rt.load()
  assert.equal(second.rt.state.capabilities.globalToolGrants['dsh:tool:read'], 'dsh:tool:read')
  assert.deepEqual(second.rt.botOf(newcomer.id).dshAccess.deny, [])
  assert.equal(evaluateTool(second.rt, 'm1', 'read').allow, false)
  assert.equal(evaluateTool(second.rt, newcomer.sessionId, 'read').allow, true)
})

test('partial seeding follows late registration and restart without undoing team or individual choices', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-incremental-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const team = structuredClone(TEAM)
  team.bots.b2.dshAccess = { mode: 'restrict', selected: ['dsh:tool:read'], deny: ['grep'] }
  team.capabilities = { items: {}, disabledTools: ['bash'] }
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const first = startAt(home, { tools: [{ name: 'read' }, { name: 'bash' }] })
  try {
    await first.rt.load()
    await first.call('team-capability-allowlist', { id: 'dsh:tool:read', enabled: false })
    await first.call('team-capability-allowlist', { id: 'dsh:tool:write', enabled: false })
    first.setLiveTools(['read', 'grep', 'bash', 'write'].map(name => ({ name })))
    await first.emitToolsChange()
    await t.waitFor(() => assert.deepEqual(first.state().capabilities.globalToolGrants, { 'dsh:tool:grep': 'dsh:tool:grep' }))
    assert.equal(evaluateTool(first.rt, 'b2', 'grep').allow, false)
    assert.equal(evaluateTool(first.rt, 'b2', 'read').allow, true)
    // Chief keeps live non-paused `read` via Team Enabled Capability Pool (Ticket 03); globalToolGrants gates ordinary Bots.
    assert.equal(evaluateTool(first.rt, 'm1', 'read').allow, true)
  } finally { await first.stop() }
  const second = startAt(home, { tools: ['read', 'grep', 'glob', 'bash', 'write'].map(name => ({ name })) })
  t.after(second.stop)
  await second.rt.load()
  assert.deepEqual(second.state().capabilities.globalToolGrants, { 'dsh:tool:grep': 'dsh:tool:grep', 'dsh:tool:glob': 'dsh:tool:glob' })
  assert.equal(evaluateTool(second.rt, 'b2', 'read').allow, true)
})

test('proposeAccessApproval skips inherited globalToolGrants for normal Bots and refuses denied or Edge Bots', async (t) => {
  const { proposeAccessApproval } = await import('../src/host/grant-approvals.js')
  const team = structuredClone(TEAM)
  team.bots.m1.dshAccess = { mode: 'restrict', skills: true, allow: [], deny: [], selected: [] }
  team.bots.b2.dshAccess = { mode: 'restrict', skills: true, allow: [], deny: ['bash'], selected: [] }
  team.bots.edge = {
    id: 'edge', sessionId: 'edge', name: 'Edge', role: 'Edge', model: 'deepseek/v4', instructions: '', createdAt: 3,
    dshAccess: { mode: 'restrict', skills: false, allow: [], deny: ['*'] },
  }
  const { rt, stop } = start(team, {
    liveTools: [
      { name: 'read', description: 'Read' },
      { name: 'bash', description: 'Bash' },
    ],
  })
  t.after(stop)
  await rt.load()
  assert.deepEqual(rt.state.capabilities.globalToolGrants, {
    'dsh:tool:read': 'dsh:tool:read',
    'dsh:tool:bash': 'dsh:tool:bash',
  })

  const redundant = await proposeAccessApproval(rt, {
    target: rt.botOf('m1'),
    requestedBy: 'm1',
    sessionId: 'm1',
    ownerBotId: 'm1',
    callKey: 'k1',
    callId: 'c1',
    reason: 'redundant ask',
    requested: ['dsh:tool:bash'],
  })
  assert.equal(redundant.ok, false)
  assert.match(redundant.message, /already has these exact DSH selections/)

  const denied = await proposeAccessApproval(rt, {
    target: rt.botOf('b2'),
    requestedBy: 'b2',
    sessionId: 'b2',
    ownerBotId: 'b2',
    callKey: 'k2',
    callId: 'c2',
    reason: 'denied ask',
    requested: ['dsh:tool:bash'],
  })
  assert.equal(denied.ok, false)
  assert.match(denied.message, /denied/i)

  const edge = await proposeAccessApproval(rt, {
    target: rt.botOf('edge'),
    requestedBy: 'edge',
    sessionId: 'edge',
    ownerBotId: 'edge',
    callKey: 'k3',
    callId: 'c3',
    reason: 'edge ask',
    requested: ['dsh:tool:read'],
  })
  assert.equal(edge.ok, false)
  assert.match(edge.message, /denied/i)
})

test('late default migration bumps dshAccessRevision and serializes with concurrent updateBot', async (t) => {
  const homeA = mkdtempSync(join(tmpdir(), 'ds-bot-rev-bump-'))
  t.after(() => rmSync(homeA, { recursive: true, force: true, maxRetries: 5 }))
  const teamA = structuredClone(TEAM)
  teamA.defaultDshToolsSeeded = true
  teamA.bots.m1.dshAccess = { mode: 'restrict', skills: true, allow: [], deny: [], selected: ['dsh:tool:read'] }
  teamA.bots.m1.dshAccessRevision = 0
  writeFileSync(join(homeA, 'state.json'), JSON.stringify(teamA))

  const runA = startAt(homeA, { tools: [] })
  t.after(runA.stop)
  await runA.rt.load()
  assert.equal(runA.rt.botOf('m1').dshAccessRevision, 0)

  runA.setLiveTools([{ name: 'bash', description: 'Bash' }])
  await runA.emitToolsChange()
  await t.waitFor(() => assert.equal(runA.rt.state.capabilities.globalToolGrants?.['dsh:tool:bash'], 'dsh:tool:bash'))
  assert.deepEqual(runA.rt.botOf('m1').dshAccess.deny, ['bash'])
  assert.equal(runA.rt.botOf('m1').dshAccessRevision, 1)

  await assert.rejects(
    runA.rt.updateBot('m1', {
      dshAccess: { mode: 'restrict', skills: true, allow: [], deny: [], selected: [] },
      dshAccessExpectedRevision: 0,
    }),
    /changed since it was loaded/i,
  )
  assert.deepEqual(runA.rt.botOf('m1').dshAccess.deny, ['bash'])

  const homeB = mkdtempSync(join(tmpdir(), 'ds-bot-concurrent-seed-'))
  t.after(() => rmSync(homeB, { recursive: true, force: true, maxRetries: 5 }))
  const teamB = structuredClone(TEAM)
  teamB.defaultDshToolsSeeded = true
  teamB.bots.m1.dshAccess = { mode: 'restrict', skills: true, allow: [], deny: [], selected: ['dsh:tool:read'] }
  teamB.bots.m1.dshAccessRevision = 0
  writeFileSync(join(homeB, 'state.json'), JSON.stringify(teamB))

  const runB = startAt(homeB, { tools: [] })
  t.after(runB.stop)
  await runB.rt.load()
  const origSave = runB.rt.save
  let firstSave = true
  runB.rt.save = async (...args) => {
    if (firstSave) {
      firstSave = false
      await new Promise(resolve => setTimeout(resolve, 120))
    }
    return origSave(...args)
  }
  const updatePromise = runB.rt.updateBot('m1', {
    dshAccess: { mode: 'restrict', skills: false, allow: [], deny: ['grep'], selected: ['dsh:tool:read'] },
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  runB.setLiveTools([{ name: 'bash', description: 'Bash' }])
  await runB.emitToolsChange()
  await updatePromise
  await t.waitFor(() => assert.equal(runB.rt.state.capabilities.globalToolGrants?.['dsh:tool:bash'], 'dsh:tool:bash'))
  assert.equal(runB.rt.botOf('m1').dshAccess.skills, true)
  assert.ok(runB.rt.botOf('m1').dshAccess.deny.includes('grep'))
  assert.ok(runB.rt.botOf('m1').dshAccess.deny.includes('bash'))
  assert.equal(runB.rt.botOf('m1').dshAccessRevision, 2)
})

test('manual team allowlist decisions before default registration migrate legacy Bots', async (t) => {
  const homeA = mkdtempSync(join(tmpdir(), 'ds-bot-early-revoke-'))
  t.after(() => rmSync(homeA, { recursive: true, force: true, maxRetries: 5 }))
  const teamA = structuredClone(TEAM)
  teamA.defaultDshToolsSeeded = true
  teamA.bots.m1.dshAccess = { mode: 'restrict', skills: true, allow: [], deny: [], selected: ['dsh:tool:read', 'dsh:tool:bash'] }
  teamA.bots.m1.grantRecords = [
    { id: 'dsh:tool:read', kind: 'tool', identity: 'dsh:tool:read', grantVersion: 1, approvedAt: 1 },
    { id: 'dsh:tool:bash', kind: 'tool', identity: 'dsh:tool:bash', grantVersion: 1, approvedAt: 1 },
  ]
  teamA.bots.m1.dshAccessRevision = 0
  writeFileSync(join(homeA, 'state.json'), JSON.stringify(teamA))

  const runA = startAt(homeA, { tools: [] })
  t.after(runA.stop)
  await runA.rt.load()
  await runA.call('team-capability-allowlist', { id: 'dsh:tool:bash', enabled: false })
  assert.deepEqual(runA.rt.botOf('m1').dshAccess.selected, ['dsh:tool:read'])
  assert.deepEqual(runA.rt.botOf('m1').grantRecords.map(r => r.id), ['dsh:tool:read'])
  assert.equal(runA.rt.botOf('m1').dshAccessRevision, 1)
  runA.setLiveTools([{ name: 'bash', description: 'Bash' }])
  await runA.emitToolsChange()
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(runA.rt.state.capabilities.globalToolGrants?.['dsh:tool:bash'], undefined)
  assert.equal(evaluateTool(runA.rt, 'm1', 'bash').allow, false)

  const homeB = mkdtempSync(join(tmpdir(), 'ds-bot-early-grant-'))
  t.after(() => rmSync(homeB, { recursive: true, force: true, maxRetries: 5 }))
  const teamB = structuredClone(TEAM)
  teamB.defaultDshToolsSeeded = true
  teamB.bots.m1.dshAccess = { mode: 'restrict', skills: true, allow: [], deny: [], selected: ['dsh:tool:read'] }
  teamB.bots.m1.dshAccessRevision = 0
  writeFileSync(join(homeB, 'state.json'), JSON.stringify(teamB))

  const runB = startAt(homeB, { tools: [] })
  t.after(runB.stop)
  await runB.rt.load()
  runB.setLiveTools([{ name: 'bash', description: 'Bash' }])
  await runB.call('team-capability-allowlist', { id: 'dsh:tool:bash', enabled: true, confirmed: true, identity: 'dsh:tool:bash' })
  assert.equal(runB.rt.state.capabilities.globalToolGrants['dsh:tool:bash'], 'dsh:tool:bash')
  assert.ok(runB.rt.botOf('m1').dshAccess.deny.includes('bash'))
  assert.equal(runB.rt.botOf('m1').dshAccessRevision, 1)
  assert.equal(evaluateTool(runB.rt, 'm1', 'bash').allow, false)
})

test('unpausing a startup-paused default tool seeds it atomically, and failed late seeding retries', async (t) => {
  const homeA = mkdtempSync(join(tmpdir(), 'ds-bot-unpause-seed-'))
  t.after(() => rmSync(homeA, { recursive: true, force: true, maxRetries: 5 }))
  const teamA = structuredClone(TEAM)
  teamA.capabilities = { items: {}, disabledTools: ['bash'] }
  writeFileSync(join(homeA, 'state.json'), JSON.stringify(teamA))

  const runA = startAt(homeA, { tools: [{ name: 'bash', description: 'Bash' }] })
  t.after(runA.stop)
  await runA.rt.load()
  assert.equal(runA.rt.state.capabilities.globalToolGrants?.['dsh:tool:bash'], undefined)
  assert.ok(!runA.rt.state.capabilities.pendingDefaultToolIds || runA.rt.state.capabilities.pendingDefaultToolIds.includes('dsh:tool:bash'))
  await runA.call('team-capability-availability', { kind: 'tool', name: 'bash', enabled: true })
  assert.equal(runA.state().capabilities.disabledTools.includes('bash'), false)
  assert.equal(runA.state().capabilities.globalToolGrants['dsh:tool:bash'], 'dsh:tool:bash')
  // Ordinary Bot b2 receives the unpaused globalToolGrant; Chief m1 remains hard-blocked from bash (Ticket 02).
  assert.equal(evaluateTool(runA.rt, 'b2', 'bash').allow, true)
  assert.equal(evaluateTool(runA.rt, 'm1', 'bash').allow, false)

  const homeB = mkdtempSync(join(tmpdir(), 'ds-bot-seed-retry-'))
  t.after(() => rmSync(homeB, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(homeB, 'state.json'), JSON.stringify(TEAM))

  const runB = startAt(homeB, { tools: [] })
  t.after(runB.stop)
  await runB.rt.load()
  const origSave = runB.rt.save
  let failedOnce = false
  let failSave = true
  runB.rt.save = async (...args) => {
    if (failSave) {
      failSave = false
      failedOnce = true
      throw new Error('injected transient save failure')
    }
    return origSave(...args)
  }
  runB.setLiveTools([{ name: 'bash', description: 'Bash' }])
  await runB.emitToolsChange()
  await t.waitFor(() => assert.equal(failedOnce, true))
  assert.equal(runB.rt.state.capabilities.globalToolGrants?.['dsh:tool:bash'], undefined)
  await t.waitFor(() => assert.equal(runB.state().capabilities?.globalToolGrants?.['dsh:tool:bash'], 'dsh:tool:bash'), { timeout: 1500 })
})
