import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { createMcpHandler } from '../packages/dk-dsh-edge-gateway/src/mcp.js'
import {
  buildBotCapabilityCard,
  formatBotCardLines,
  isDelegationCandidateVisible,
  rankBotsForQuery,
  renderBotCardDetails,
} from '../src/host/bot-capability-card.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { fakeContext } from './fake-ctx.js'

async function startRuntime(initialState) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-capability-card-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(initialState))
  const ctx = fakeContext()
  Object.assign(ctx, {
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async sessionId => ({ agent: { session: { id: sessionId }, followup() {} } }), selectModel: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  const list = (args, sessionId) => rt.teamTools.find(d => d.name === 'list_bots').execute(args, { agent: { id: sessionId } })
  const delegate = (args, sessionId) => rt.teamTools.find(d => d.name === 'delegate_work').execute(args, { agent: { id: sessionId } })
  await list({}, Object.keys(initialState.bots)[0])
  return {
    rt,
    list,
    delegate,
    stop: async () => {
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

function makeReq(body) {
  const req = new EventEmitter()
  req.headers = {
    accept: 'application/json',
    'content-type': 'application/json',
    'mcp-protocol-version': '2025-11-25',
  }
  req.destroy = () => {}
  queueMicrotask(() => {
    req.emit('data', Buffer.from(JSON.stringify(body)))
    req.emit('end')
  })
  return req
}

function makeRes() {
  let status = 0
  let raw = ''
  return {
    writeHead(code) { status = code },
    end(chunk = '') { raw += String(chunk) },
    result() {
      return { status, body: raw ? JSON.parse(raw) : null }
    },
  }
}

test('bare Bot renders zero capability card lines for byte-for-byte backward compatibility', () => {
  const bareBot = {
    id: 'b1',
    name: 'Writer',
    role: 'Write',
    instructions: 'Keep the diary of the user.\n   \n',
  }
  const rt = { state: { bots: { b1: bareBot }, capabilities: {} }, isMain: () => false, botOf: id => (id === 'b1' ? bareBot : undefined) }
  const card = buildBotCapabilityCard(rt, bareBot, { selfId: 'a' })
  assert.deepEqual(card.tools, [])
  assert.deepEqual(card.skills, [])
  assert.deepEqual(card.mcp, [])
  assert.deepEqual(card.capabilities, [])
  assert.equal(card.permission, undefined)
  assert.equal('handles' in card, false)
  assert.equal('excludes' in card, false)
  assert.equal(card.instructionsSummary, undefined)
  assert.equal(card.affinity, false)
  assert.deepEqual(formatBotCardLines(card), [])
  assert.equal(renderBotCardDetails(rt, bareBot, { selfId: 'a' }), '')
})

test('capability card aggregates live DSH tools, MCP, skills, shared capabilities, permissions, and multi-line instructions summary', () => {
  const assetBot = {
    id: 'assets',
    name: 'Assets',
    role: 'Asset Manager',
    permission: 'workspace',
    workDir: '/repo/assets',
    extraDirs: ['/repo/shared'],
    dshAccess: {
      mode: 'restrict',
      skills: true,
      deny: ['web_search'],
      selected: [
        'dsh:tool:asset_put',
        'dsh:tool:web_search',
        'dsh:tool:disabled_tool',
        'dsh:tool:subagent',
        'dsh:skill:asset-taxonomy',
        'dsh:skill:disabled_skill',
        'dsh:mcp:vault:mcp__vault__put',
        'dsh:mcp:vault:mcp__vault__get',
        'dsh:mcp:vault:mcp__vault__list',
        'dsh:mcp:vault:mcp__vault__delete',
        'dsh:mcp:vault:mcp__vault__stats',
        'dsh:mcp:paused:mcp__paused__ping',
      ],
    },
    capabilities: ['taxonomy-guide', 'global-disabled-cap'],
    instructions: 'Line 1 summary\nLine 2 full capability description',
  }
  const multiLineBot = {
    id: 'proto',
    name: 'Builder',
    role: 'Product Expert',
    instructions: 'Own prototypes.\nTranslate product ideas into working demos and validate feasibility.',
  }
  const rt = {
    state: {
      bots: { assets: assetBot, proto: multiLineBot },
      capabilities: {
        disabledTools: ['disabled_tool'],
        disabledSkills: ['disabled_skill'],
        disabledMcpServers: ['paused'],
        disabledNames: ['global-disabled-cap'],
        items: {
          'taxonomy-guide': { kind: 'skill', description: 'Classify durable assets cleanly' },
          'denied-cap': { kind: 'skill', description: 'Should stay hidden' },
          'global-disabled-cap': { kind: 'skill', description: 'Disabled globally' },
          'ops-pack': { kind: 'pack', description: 'Standard ops bundle', items: ['taxonomy-guide'] },
        },
      },
    },
    isMain: () => false,
    botOf: id => rt.state.bots[id],
  }

  const card = buildBotCapabilityCard(rt, assetBot, { selfId: 'entry', threadBotIds: new Set(['assets']) })
  assert.deepEqual(card.tools, ['asset_put'])
  assert.deepEqual(card.skills, ['asset-taxonomy'])
  assert.deepEqual(card.mcp, [{ server: 'vault', tools: ['put', 'get', 'list', 'delete', 'stats'] }])
  assert.deepEqual(card.capabilities.map(item => item.name), ['taxonomy-guide'])
  assert.equal(card.permission, 'workspace')
  assert.equal('handles' in card, false)
  assert.equal('excludes' in card, false)
  assert.equal(card.instructionsSummary, 'Line 1 summary Line 2 full capability description')
  assert.equal(card.affinity, true)

  const lines = formatBotCardLines(card)
  assert.deepEqual(lines, [
    '  capabilities: permission workspace; tools: asset_put; mcp:vault(put, get, list, delete, +1); skills: asset-taxonomy; shared: taxonomy-guide (Classify durable assets cleanly)',
    '  summary: Line 1 summary Line 2 full capability description',
    '  affinity: previously handled work in this thread',
  ])

  const multiCard = buildBotCapabilityCard(rt, multiLineBot, { selfId: 'entry' })
  assert.equal(multiCard.instructionsSummary, 'Own prototypes. Translate product ideas into working demos and validate feasibility.')
  assert.deepEqual(formatBotCardLines(multiCard), [
    '  summary: Own prototypes. Translate product ideas into working demos and validate feasibility.',
  ])
})

test('isDelegationCandidateVisible enforces self, external Main hiding, deletingBots, and isolatedCallContext', () => {
  const bots = {
    entry: { id: 'entry', name: 'Entry', sessionId: 'dm-entry' },
    assets: { id: 'assets', name: 'Assets', sessionId: 'dm-assets' },
    shared: { id: 'shared', name: 'Shared', sessionId: 'dm-entry' },
    main: { id: 'main', name: 'Chief', sessionId: 'dm-main' },
  }
  const rt = {
    state: { bots },
    isMain: id => id === 'main',
    botOf: id => bots[id],
    chatOf: id => bots[id]?.sessionId,
    deletingBots: new Set(),
  }

  assert.equal(isDelegationCandidateVisible(rt, 'entry', bots.entry, { isExternal: true }), true)
  assert.equal(isDelegationCandidateVisible(rt, 'entry', bots.main, { isExternal: true }), false)
  assert.equal(isDelegationCandidateVisible(rt, 'entry', bots.main, { isExternal: false }), true)
  assert.equal(isDelegationCandidateVisible(rt, 'entry', bots.assets, { isExternal: false }), true)
  // Shared chat session is not isolated -> hidden
  assert.equal(isDelegationCandidateVisible(rt, 'entry', bots.shared, { isExternal: false }), false)
  // Deleting target is hidden
  rt.deletingBots.add('assets')
  assert.equal(isDelegationCandidateVisible(rt, 'entry', bots.assets, { isExternal: false }), false)
})

test('rankBotsForQuery supports Chinese/English matching, delivered-only scoped history (no resultSummary leak), affinity, and Top-K', () => {
  const bots = {
    assets: {
      id: 'assets',
      name: '资产管理',
      role: 'Asset Curator',
      dshAccess: { mode: 'restrict', skills: true, selected: ['dsh:tool:asset_put', 'dsh:tool:asset_search'] },
      instructions: '负责资产归类、校验、入库沉淀与检索。',
    },
    info: {
      id: 'info',
      name: '信息专员',
      role: 'Research Analyst',
      dshAccess: { mode: 'restrict', skills: true, selected: ['dsh:tool:web_search'] },
      instructions: '负责调研、日常重点采集与每周周报汇总。',
    },
    proto: {
      id: 'proto',
      name: '产品专家',
      role: 'Prototype Builder',
      instructions: 'Turn product ideas into interactive prototype demos.',
    },
    archive: {
      id: 'archive',
      name: '归档助手',
      role: 'Archiver',
      instructions: 'Backup old records.',
    },
  }
  const doneCalls = [
    {
      callId: 'c-delivered',
      callerBotId: 'entry',
      calleeBotId: 'archive',
      parentWorkId: 'w-fg-entry',
      childWorkId: 'w1',
      status: 'done',
      deliveryStatus: 'delivered',
      settledAt: 100,
    },
    {
      callId: 'c-archived-refused',
      callerBotId: 'entry',
      calleeBotId: 'archive',
      parentWorkId: 'w-fg-entry',
      childWorkId: 'w-refused',
      status: 'done',
      deliveryStatus: 'archived',
      resultSummary: null,
      settledAt: 200,
    },
    {
      callId: 'c-other-caller',
      callerBotId: 'someone-else',
      calleeBotId: 'archive',
      parentWorkId: 'w-fg-other',
      childWorkId: 'w-other',
      status: 'done',
      deliveryStatus: 'delivered',
      settledAt: 300,
    },
    {
      callId: 'c-ext-root',
      callerBotId: 'entry',
      calleeBotId: 'archive',
      parentWorkId: 'root-ext-1',
      childWorkId: 'w-ext',
      rootWorkId: 'root-ext-1',
      status: 'done',
      deliveryStatus: 'delivered',
      settledAt: 400,
    },
    {
      callId: 'c-other-room',
      callerBotId: 'entry',
      calleeBotId: 'archive',
      parentWorkId: 'w-room-other',
      childWorkId: 'w-other-room',
      roomId: 'r-other',
      status: 'done',
      deliveryStatus: 'delivered',
      settledAt: 500,
    },
  ]
  const works = {
    'w-fg-entry': { workId: 'w-fg-entry', botId: 'entry', kind: 'foreground', originKind: 'bot' },
    'w-fg-other': { workId: 'w-fg-other', botId: 'someone-else', kind: 'foreground', originKind: 'bot' },
    'w-room-other': { workId: 'w-room-other', botId: 'entry', kind: 'room_work', roomId: 'r-other', originKind: 'group' },
    'root-ext-1': { workId: 'root-ext-1', botId: 'entry', kind: 'task', originKind: 'external', externalRunId: 'run-1' },
    w1: { workId: 'w1', title: 'Quarterly compliance ledger export', meta: { goal: 'compliance ledger' }, resultSummary: 'topsecret_result_token_alpha' },
    'w-refused': { workId: 'w-refused', title: 'Refused external title keyword', resultSummary: 'topsecret_refused_keyword' },
    'w-other': { workId: 'w-other', title: 'Other caller private task keyword' },
    'w-ext': { workId: 'w-ext', title: 'External root task keyword', originKind: 'external' },
    'w-other-room': { workId: 'w-other-room', title: 'privatecanary', roomId: 'r-other', originKind: 'group' },
  }
  const rt = {
    state: { bots, capabilities: {} },
    isMain: () => false,
    botOf: id => bots[id],
    coordDb: {
      isClosed: () => false,
      listCalls: () => doneCalls,
      getWork: id => works[id],
    },
  }

  assert.deepEqual(
    rankBotsForQuery(rt, Object.values(bots), '资产入库', { selfId: 'entry' }).map(bot => bot.id),
    ['assets'],
  )
  assert.equal(rankBotsForQuery(rt, Object.values(bots), '周报', { selfId: 'entry' })[0]?.id, 'info')
  assert.equal(rankBotsForQuery(rt, Object.values(bots), '调研', { selfId: 'entry' })[0]?.id, 'info')
  assert.equal(rankBotsForQuery(rt, Object.values(bots), 'prototype', { selfId: 'entry' })[0]?.id, 'proto')
  assert.equal(rankBotsForQuery(rt, Object.values(bots), 'asset_put', { selfId: 'entry' })[0]?.id, 'assets')
  // Multi-intent query still matches Asset Manager cleanly.
  assert.ok(rankBotsForQuery(rt, Object.values(bots), '把调研报告入库', { selfId: 'entry' }).some(bot => bot.id === 'assets'))
  // Delivered own-caller goal matches; resultSummary, archived calls, other callers, and external roots do NOT leak.
  assert.deepEqual(rankBotsForQuery(rt, Object.values(bots), 'compliance ledger', { selfId: 'entry' }).map(b => b.id), ['archive'])
  assert.deepEqual(rankBotsForQuery(rt, Object.values(bots), 'topsecret_result_token_alpha', { selfId: 'entry' }), [])
  assert.deepEqual(rankBotsForQuery(rt, Object.values(bots), 'topsecret_refused_keyword', { selfId: 'entry' }), [])
  assert.deepEqual(rankBotsForQuery(rt, Object.values(bots), 'Refused external title keyword', { selfId: 'entry' }), [])
  assert.deepEqual(rankBotsForQuery(rt, Object.values(bots), 'Other caller private task keyword', { selfId: 'entry' }), [])
  assert.deepEqual(rankBotsForQuery(rt, Object.values(bots), 'External root task keyword', { selfId: 'entry' }), [])
  assert.deepEqual(
    rankBotsForQuery(rt, Object.values(bots), 'External root task keyword', { isExternal: true, externalRootWorkId: 'root-ext-1' }).map(b => b.id),
    ['archive'],
  )
  assert.deepEqual(
    rankBotsForQuery(rt, Object.values(bots), 'External root task keyword', { isExternal: true, externalRootWorkId: 'root-other' }),
    [],
  )
  // Other-room goal must not leak into another room or own chat.
  assert.deepEqual(rankBotsForQuery(rt, [bots.archive], 'privatecanary', { selfId: 'entry', roomId: 'r-current' }), [])
  assert.deepEqual(rankBotsForQuery(rt, [bots.archive], 'privatecanary', { selfId: 'entry' }), [])
  assert.deepEqual(rankBotsForQuery(rt, [bots.archive], 'privatecanary', { selfId: 'entry', roomId: 'r-other' }).map(b => b.id), ['archive'])
  // Affinity must not turn a capability gap into a false match.
  assert.deepEqual(
    rankBotsForQuery(rt, Object.values(bots), 'quantum teleportation', { selfId: 'entry', threadBotIds: new Set(['assets', 'info']) }),
    [],
  )
  // Default Top-K = 8.
  const many = Array.from({ length: 12 }, (_, idx) => ({
    id: `m${idx}`,
    name: `Worker${idx}`,
    role: 'prototype helper',
  }))
  assert.equal(rankBotsForQuery({ state: { bots: {}, capabilities: {} }, isMain: () => false }, many, 'prototype', { selfId: 'entry' }).length, 8)
})

test('coordination-db listCalls(order: "desc") keeps newest settled call visible past 500 historical calls', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-listcalls-desc-'))
  let tick = 1_700_000_000_000
  const db = openCoordinationDb({ home, now: () => ++tick })
  t.after(() => {
    db.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const parent = db.createWork({ botId: 'entry', kind: 'task', title: 'parent' }).work
  for (let i = 0; i < 505; i += 1) {
    const child = db.createWork({ botId: 'assets', kind: 'task', title: `old-${i}` }).work
    db.createCall({ parentWorkId: parent.workId, childWorkId: child.workId, callerBotId: 'entry', calleeBotId: 'assets' })
    db.settleWork({ workId: child.workId, outcome: 'done', force: true, summary: 'ok' })
  }
  const latestChild = db.createWork({ botId: 'info', kind: 'task', title: 'fresh_latest_target_xyz' }).work
  db.createCall({ parentWorkId: parent.workId, childWorkId: latestChild.workId, callerBotId: 'entry', calleeBotId: 'info' })
  db.settleWork({ workId: latestChild.workId, outcome: 'done', force: true, summary: 'ok' })

  const rt = {
    state: {
      bots: {
        entry: { id: 'entry', name: 'Entry' },
        assets: { id: 'assets', name: 'Assets' },
        info: { id: 'info', name: 'Info' },
      },
      capabilities: {},
    },
    isMain: () => false,
    botOf: id => rt.state.bots[id],
    existingCoordDb: () => db,
  }
  const matches = rankBotsForQuery(rt, [rt.state.bots.assets, rt.state.bots.info], 'fresh_latest_target_xyz', { selfId: 'entry' })
  assert.deepEqual(matches.map(b => b.id), ['info'])
})

test('coordination-db listCalls null filters prevent room/external calls from crowding own-chat goals before LIMIT 200', async (t) => {
  const { scopedDeliveredCalls } = await import('../src/host/bot-capability-card.js')
  const home = mkdtempSync(join(tmpdir(), 'dsb-listcalls-null-'))
  let tick = 1_700_000_000_000
  const db = openCoordinationDb({ home, now: () => ++tick })
  t.after(() => {
    db.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const fg = db.ensureForegroundWork({ botId: 'entry', sessionId: 'dm-entry' }).work
  const ownNeedle = db.createWork({ botId: 'info', kind: 'task', title: 'own_chat_buried_needle', parentWorkId: fg.workId }).work
  db.createCall({ parentWorkId: fg.workId, childWorkId: ownNeedle.workId, callerBotId: 'entry', calleeBotId: 'info' })
  db.settleWork({ workId: ownNeedle.workId, outcome: 'done', force: true, summary: 'ok' })

  const otherTask = db.createWork({ botId: 'entry', kind: 'task', title: 'separate non-room task' }).work
  const otherTaskChild = db.createWork({ botId: 'assets', kind: 'task', title: 'other_task_child', parentWorkId: otherTask.workId }).work
  db.createCall({ parentWorkId: otherTask.workId, childWorkId: otherTaskChild.workId, callerBotId: 'entry', calleeBotId: 'assets' })
  db.settleWork({ workId: otherTaskChild.workId, outcome: 'done', force: true, summary: 'ok' })

  const roomParent = db.createWork({ botId: 'entry', kind: 'room_work', roomId: 'r1', originKind: 'group', title: 'room parent' }).work
  for (let i = 0; i < 210; i += 1) {
    const child = db.createWork({ botId: 'assets', kind: 'room_work', roomId: 'r1', originKind: 'group', title: `room-${i}` }).work
    db.createCall({ parentWorkId: roomParent.workId, childWorkId: child.workId, callerBotId: 'entry', calleeBotId: 'assets', roomId: 'r1' })
    db.settleWork({ workId: child.workId, outcome: 'done', force: true, summary: 'ok' })
  }
  const extRoot = db.createWork({ botId: 'entry', kind: 'task', originKind: 'external', externalRunId: 'run-ext', title: 'ext root' }).work
  for (let i = 0; i < 210; i += 1) {
    const child = db.createWork({ botId: 'assets', kind: 'task', originKind: 'external', rootWorkId: extRoot.workId, title: `ext-${i}` }).work
    db.createCall({ parentWorkId: extRoot.workId, childWorkId: child.workId, callerBotId: 'entry', calleeBotId: 'assets', rootWorkId: extRoot.workId })
    db.settleWork({ workId: child.workId, outcome: 'done', force: true, summary: 'ok' })
  }

  const rt = {
    state: {
      bots: {
        entry: { id: 'entry', name: 'Entry' },
        assets: { id: 'assets', name: 'Assets' },
        info: { id: 'info', name: 'Info' },
      },
      capabilities: {},
    },
    isMain: () => false,
    botOf: id => rt.state.bots[id],
    existingCoordDb: () => db,
  }
  const matches = rankBotsForQuery(rt, [rt.state.bots.assets, rt.state.bots.info], 'own_chat_buried_needle', { selfId: 'entry' })
  assert.deepEqual(matches.map(b => b.id), ['info'])
  // Strict own-chat affinity only matches fg.workId, not an unrelated non-room task.
  const strictCalls = scopedDeliveredCalls(rt, { selfId: 'entry', currentWorkId: fg.workId, strictThread: true })
  assert.deepEqual(strictCalls.map(c => c.calleeBotId), ['info'])
})

test('list_bots reflects live config changes, hard-filters candidates, scopes affinity strictly to delivered thread calls, and hides Main Bots on delegate_work errors', async (t) => {
  const initial = {
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Boss', sessionId: 'chief', createdAt: 1 },
      entry: { id: 'entry', name: 'FrontDoor', role: 'Router', sessionId: 'entry', createdAt: 2 },
      assets: {
        id: 'assets',
        name: 'AssetMgr',
        role: 'Assets',
        sessionId: 'assets',
        createdAt: 3,
        permission: 'workspace',
        dshAccess: { mode: 'restrict', skills: true, selected: ['dsh:tool:asset_put'] },
        instructions: '资产归类与入库。\nMaintain clean durable asset indexes and schemas.',
      },
      info: {
        id: 'info',
        name: 'InfoBot',
        role: 'Research',
        sessionId: 'info',
        createdAt: 4,
        dshAccess: { mode: 'restrict', skills: true, selected: ['dsh:tool:web_search'] },
        instructions: '调研与周报汇总。',
      },
    },
    rooms: {
      r1: { id: 'r1', name: 'Ops', members: ['entry', 'info'], mode: 'admin', admin: 'entry', named: true, sessions: { entry: 'grp-entry-r1' } },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    views: {},
    prefs: {},
    revision: 0,
  }
  const { rt, list, delegate, stop } = await startRuntime(initial)
  t.after(stop)

  // Dynamic tool update immediately reflects in list_bots without prompt changes.
  const before = await list({}, 'entry')
  assert.match(before, /AssetMgr[\s\S]*capabilities: permission workspace; tools: asset_put\n {2}summary: 资产归类与入库。 Maintain clean durable asset indexes and schemas\.\n {2}now: idle/)
  assert.doesNotMatch(before, / {2}excludes:/)
  rt.state.bots.assets.dshAccess.selected.push('dsh:tool:asset_verify')
  rt.state.bots.proto = {
    id: 'proto',
    name: 'ProtoBot',
    role: 'Product',
    sessionId: 'proto',
    createdAt: 5,
    instructions: 'Own prototypes.\nBuild fast testable mockups for product ideas.',
  }
  const after = await list({}, 'entry')
  assert.match(after, /tools: asset_put, asset_verify/)
  assert.match(after, /ProtoBot \(Product\)[\s\S]*summary: Own prototypes\. Build fast testable mockups for product ideas\./)

  // External session hides Main Bot in list_bots and unknown delegate_work target errors.
  rt.externalOwners.set('ext-entry-1', {
    botId: 'entry',
    threadId: 'th1',
    rootWorkId: 'ext-root-1',
    callerId: 'caller-1',
    sessionEpoch: 0,
  })
  const extAll = await list({}, 'ext-entry-1')
  assert.doesNotMatch(extAll, /Chief/)
  assert.match(extAll, /AssetMgr/)
  assert.equal(await list({ bot: 'Chief' }, 'ext-entry-1'), 'No Bot named Chief. Team: FrontDoor, AssetMgr, InfoBot, ProtoBot')
  assert.equal(await list({ bot: 'NoSuchBot' }, 'ext-entry-1'), 'No Bot named NoSuchBot. Team: FrontDoor, AssetMgr, InfoBot, ProtoBot')
  const chiefDelegateErr = await delegate({ to: 'Chief', goal: 'hi' }, 'ext-entry-1').then(() => undefined, err => err.message)
  const unknownDelegateErr = await delegate({ to: 'NoSuchBot', goal: 'hi' }, 'ext-entry-1').then(() => undefined, err => err.message)
  assert.ok(chiefDelegateErr && unknownDelegateErr)
  assert.equal(chiefDelegateErr.replace('"Chief"', '"TARGET"'), unknownDelegateErr.replace('"NoSuchBot"', '"TARGET"'))
  assert.doesNotMatch(unknownDelegateErr, /Chief/)
  assert.match(unknownDelegateErr, /AssetMgr/)

  // Deleting Bots and non-isolated shared-chat Bots are hidden from both Bots and Group chats (roomLine).
  rt.deletingBots.add('info')
  const withDeleting = await list({}, 'entry')
  assert.doesNotMatch(withDeleting, /InfoBot/)
  assert.match(withDeleting, /"Ops" — members: FrontDoor/)
  rt.deletingBots.delete('info')
  const origChatOf = rt.chatOf
  rt.chatOf = id => (id === 'info' ? 'entry' : origChatOf(id))
  try {
    const withSharedChat = await list({}, 'entry')
    assert.doesNotMatch(withSharedChat, /InfoBot/)
    assert.match(withSharedChat, /"Ops" — members: FrontDoor/)
  } finally {
    rt.chatOf = origChatOf
  }

  // Query matching and capability gap message.
  const qAsset = await list({ query: '资产入库' }, 'entry')
  const qAssetBots = qAsset.split('\n\n')[0]
  assert.match(qAssetBots, /AssetMgr/)
  assert.doesNotMatch(qAssetBots, /InfoBot/)
  const qProto = await list({ query: 'prototype' }, 'entry')
  assert.match(qProto, /ProtoBot/)
  assert.equal(
    await list({ query: 'quantum_nonexistent' }, 'entry'),
    'No matching Bots found for "quantum_nonexistent". Available Bots: Chief, AssetMgr, InfoBot, ProtoBot.',
  )

  // Thread affinity isolates rooms vs own-chat vs external roots and ignores open/archived/missing-parent calls.
  const origExistingCoordDb = rt.existingCoordDb
  const worksById = {
    'fg-entry': { workId: 'fg-entry', botId: 'entry', kind: 'foreground', originKind: 'bot' },
    'other-task': { workId: 'other-task', botId: 'entry', kind: 'task', originKind: 'bot' },
    'room-r1': { workId: 'room-r1', botId: 'entry', kind: 'room_work', roomId: 'r1', originKind: 'group' },
    'ext-root-1': { workId: 'ext-root-1', botId: 'entry', kind: 'task', originKind: 'external', externalRunId: 'run-1' },
    'ext-root-2': { workId: 'ext-root-2', botId: 'entry', kind: 'task', originKind: 'external', externalRunId: 'run-2' },
  }
  const allCalls = [
    { callerBotId: 'entry', calleeBotId: 'assets', status: 'done', deliveryStatus: 'delivered', parentWorkId: 'ext-root-1', rootWorkId: 'ext-root-1' },
    { callerBotId: 'entry', calleeBotId: 'info', status: 'open', deliveryStatus: 'pending', parentWorkId: 'ext-root-1', rootWorkId: 'ext-root-1' },
    { callerBotId: 'entry', calleeBotId: 'info', status: 'done', deliveryStatus: 'delivered', parentWorkId: 'room-r1', roomId: 'r1' },
    { callerBotId: 'entry', calleeBotId: 'assets', status: 'done', deliveryStatus: 'archived', parentWorkId: 'fg-entry' },
    { callerBotId: 'entry', calleeBotId: 'assets', status: 'done', deliveryStatus: 'delivered', parentWorkId: 'other-task' },
    { callerBotId: 'entry', calleeBotId: 'assets', status: 'done', deliveryStatus: 'delivered', parentWorkId: 'missing-parent' },
    { callerBotId: 'entry', calleeBotId: 'assets', status: 'done', deliveryStatus: 'delivered', parentWorkId: 'ext-root-2', rootWorkId: 'ext-root-2' },
  ]
  let listCallsCount = 0
  const stubCoordDb = {
    isClosed: () => false,
    getForegroundWork: botId => (botId === 'entry' ? worksById['fg-entry'] : undefined),
    getWorkBySessionId: () => undefined,
    getWorkByLogicalAddress: () => undefined,
    listWorksBySessionId: () => [],
    listWorks: () => [],
    listCalls: ({ status, deliveryStatus, rootWorkId, callerBotId, roomId, parentWorkId } = {}) => {
      listCallsCount += 1
      return allCalls.filter(c => (
        (status === undefined || c.status === status)
        && (deliveryStatus === undefined || c.deliveryStatus === deliveryStatus)
        && (rootWorkId === null ? c.rootWorkId == null : (rootWorkId === undefined || c.rootWorkId === rootWorkId))
        && (callerBotId === undefined || c.callerBotId === callerBotId)
        && (roomId === null ? c.roomId == null : (roomId === undefined || c.roomId === roomId))
        && (parentWorkId === undefined || c.parentWorkId === parentWorkId)
      ))
    },
    getWork: id => worksById[id],
  }
  rt.existingCoordDb = () => stubCoordDb
  try {
    const extAff = await list({}, 'ext-entry-1')
    assert.match(extAff, /AssetMgr[\s\S]*affinity: previously handled work in this thread/)
    assert.doesNotMatch(extAff, /InfoBot[\s\S]*affinity: previously handled work in this thread/)
    // Unfiltered internal listing omits affinity and skips listCalls entirely.
    listCallsCount = 0
    const intUnfiltered = await list({}, 'entry')
    assert.doesNotMatch(intUnfiltered, /affinity: previously handled work in this thread/)
    assert.equal(listCallsCount, 0)
    // Own-chat query does NOT inherit affinity from room r1 or external roots or archived calls.
    const intOwnQuery = await list({ query: '调研' }, 'entry')
    assert.doesNotMatch(intOwnQuery, /affinity: previously handled work in this thread/)
    const intAssetQuery = await list({ query: '资产入库' }, 'entry')
    assert.doesNotMatch(intAssetQuery, /affinity: previously handled work in this thread/)
    // Room r1 query DOES show affinity for info (delivered in r1).
    const roomQuery = await list({ query: '调研', group: 'Ops' }, 'grp-entry-r1')
    assert.match(roomQuery, /InfoBot[\s\S]*affinity: previously handled work in this thread/)
  } finally {
    rt.existingCoordDb = origExistingCoordDb
  }

  // Unfiltered list with >10 eligible non-self candidates appends narrowing tip.
  for (let i = 0; i < 8; i += 1) {
    rt.state.bots[`extra${i}`] = { id: `extra${i}`, name: `Extra${i}`, role: 'Helper', sessionId: `extra${i}`, createdAt: 10 + i }
  }
  assert.match(await list({}, 'entry'), /Tip: pass query="<task>" to narrow candidates\./)
  assert.doesNotMatch(await list({ query: 'Helper' }, 'entry'), /Tip: pass query=/)
})

test('external MCP gateway list_bots only exposes externalAccess non-Main Bots without internal capability cards', async () => {
  const backendBots = [
    {
      id: 'front-1',
      name: 'Concierge',
      role: 'External Entry',
      externalAccess: true,
      isMain: false,
      permission: 'read-only',
      workDir: '/secret/front',
      instructions: 'Route tasks internally.',
      dshAccess: { mode: 'restrict', skills: true, selected: ['dsh:tool:internal_router'] },
      capabilities: ['internal-cap'],
    },
    {
      id: 'asset-1',
      name: 'AssetMgr',
      role: 'Middle Platform',
      externalAccess: false,
      isMain: false,
      dshAccess: { mode: 'restrict', skills: true, selected: ['dsh:tool:asset_put'] },
    },
    {
      id: 'main-1',
      name: 'Chief',
      role: 'Main Bot',
      externalAccess: true,
      isMain: true,
    },
  ]
  const handler = createMcpHandler({
    store: { listGrantedBotIds: () => ['front-1', 'asset-1', 'main-1'] },
    backend: { listBots: async () => backendBots },
    runs: {},
    auth: { recheckAccess: async () => ({ ok: true }) },
  })
  const req = makeReq({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'list_bots', arguments: {} },
  })
  const res = makeRes()
  await handler(req, res, { auth: { user: { id: 'u1' }, token: { id: 't1' } } })
  const out = res.result()
  assert.equal(out.status, 200)
  const payload = out.body.result.structuredContent
  assert.deepEqual(payload, {
    bots: [{ id: 'front-1', name: 'Concierge', role: 'External Entry' }],
  })
  const serialized = JSON.stringify(out.body)
  for (const secret of ['AssetMgr', 'Chief', 'asset_put', 'internal_router', 'capabilities', 'workDir', 'instructions']) {
    assert.equal(serialized.includes(secret), false, `external MCP leaked ${secret}`)
  }
})

test('list_bots filters unloaded tools and user-only skills without mutating persisted grants', async (t) => {
  const initial = {
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', role: 'Boss', sessionId: 'chief', createdAt: 1 },
      assets: {
        id: 'assets',
        name: 'VaultKeeper',
        role: 'Curator',
        sessionId: 'assets',
        createdAt: 2,
        dshAccess: {
          mode: 'restrict',
          skills: true,
          selected: [
            'dsh:tool:open_assets',
            'dsh:tool:asset_plan',
            'dsh:tool:unloaded_tool',
            'dsh:skill:manual-guide',
            'dsh:skill:active-skill',
          ],
        },
      },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    views: {},
    prefs: {},
    revision: 0,
  }
  const { rt, list, stop } = await startRuntime(initial)
  t.after(stop)
  const layerGroup = {
    getAll: () => [{ name: 'asset_plan', description: 'Plan asset changes' }],
  }
  const origGet = rt.ctx.get
  const liveToolsSvc = {
    getAll: () => [{ name: 'open_assets', description: 'Open assets' }],
    layers: {
      global: { tools: new Map([['open_assets', { name: 'open_assets' }]]), includes: new Map([['assets', layerGroup]]) },
      chainLayers: () => [],
      peek: () => undefined,
    },
  }
  const liveSkillsSvc = {
    list: async () => [
      { name: 'manual-guide', invocation: { modelInvocable: false, userInvocable: true } },
      { name: 'active-skill', invocation: { modelInvocable: true, userInvocable: true } },
    ],
  }
  rt.ctx.get = name => (name === 'tools' ? liveToolsSvc : name === 'skills' ? liveSkillsSvc : origGet(name))
  rt.ctx.reflect = { get: rt.ctx.get }

  const listed = await list({}, 'chief')
  assert.match(listed, /tools: open_assets, asset_plan/)
  assert.match(listed, /skills: active-skill/)
  assert.doesNotMatch(listed, /unloaded_tool/)
  assert.doesNotMatch(listed, /manual-guide/)

  const byMissingTool = await list({ query: 'unloaded_tool' }, 'chief')
  assert.match(byMissingTool, /^No matching Bots found/)
  const byManualSkill = await list({ query: 'manual-guide' }, 'chief')
  assert.match(byManualSkill, /^No matching Bots found/)
  const byLiveSkill = await list({ query: 'active-skill' }, 'chief')
  assert.match(byLiveSkill, /VaultKeeper/)

  // Persisted grants remain untouched.
  assert.deepEqual(rt.state.bots.assets.dshAccess.selected, [
    'dsh:tool:open_assets',
    'dsh:tool:asset_plan',
    'dsh:tool:unloaded_tool',
    'dsh:skill:manual-guide',
    'dsh:skill:active-skill',
  ])
})
