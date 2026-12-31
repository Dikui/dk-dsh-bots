import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import { buildSessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { createRuntime } from '../index.js'
import { install as installApprovals } from '../src/host/approvals.js'
import { install as installPermissions, resolveEffectivePermission } from '../src/host/permissions.js'
import { install as installStore } from '../src/host/store.js'
import { isChiefDmScopeEligible, reviewApproval, reviewChiefDmScope } from '../src/host/approval-review.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { orderedPermissionOptions, presetDanger, presetName } from '../src/client/permission-picker.js'
import { ApprovalSettings, reviewBadgeLabel } from '../src/client/approval-settings.js'
import { convertDict } from '../src/client/locales/zh-tw.js'
import { ZH } from '../src/client/locales/zh.js'
import { fakeContext } from './fake-ctx.js'

const PRESETS = {
  'read-only': { sandbox: 'read-only', approval: 'ask' },
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
  'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
  'custom-full': { sandbox: 'danger-full-access', approval: 'ask' },
}

async function createRealPermissionStack(t, { defaultPreset = 'workspace-write', approvalPolicy = 'ask' } = {}) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  ctx.provide('shell', { sandboxMode: 'workspace-write', resolve: spec => spec })
  await ctx.plugin(SandboxPolicy, { mode: 'workspace-write' })
  await ctx.plugin(ApprovalService, { policy: approvalPolicy })
  await ctx.plugin(PermissionPresetService, {
    presets: {
      'read-only': { sandbox: 'read-only', approval: 'ask' },
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
    },
    defaultPreset,
  })
  const autoDispose = ctx.permissionPresets.registerAuto(() => {})
  t.after(async () => {
    await autoDispose()
    await ctx.fiber.dispose()
  })
  return {
    dsh: ctx,
    approval: ctx.approval,
    permissionPresets: ctx.permissionPresets,
    sandboxPolicy: ctx.sandboxPolicy,
    agentsOf(map = new Map()) {
      return {
        get: id => map.get(id),
        list: () => [...map.values()],
        turnBoundaryOf: session => ctx.agents.turnBoundaryOf(session),
      }
    },
    async makeSession(id, preset, meta, { openTurn = true } = {}) {
      const data = await ctx.sessionData.createData(buildSessionHeader(SessionId(id), { cwd: '/tmp', ...meta }), {})
      const session = await ctx.sessions.prepare(data, { mode: 'create' })
      await ctx.sessions.enter(session)
      await ctx.sessions.announce(session)
      if (preset !== undefined) ctx.permissionPresets.set(session, preset)
      if (openTurn) session.append('turn/start', { turn: 1 })
      return session
    },
  }
}

function makeFakePermissionsRt({ mainBotIds = ['chief'], bots = {}, rooms = {}, coordDb, works, closedWorks } = {}) {
  const modes = new Map()
  const policies = new Map()
  const agents = new Map()
  const cancelled = []
  const presetService = {
    catalog: () => ({
      defaultPreset: 'workspace-write',
      options: [...Object.keys(PRESETS), 'auto'].map(value => ({ value, name: value })),
    }),
    resolve: (name) => {
      if (!Object.hasOwn(PRESETS, name)) throw new Error(`permission: unknown preset "${name}"`)
      return PRESETS[name]
    },
    current: session => modes.get(session?.id ?? session) ?? 'workspace-write',
    set: (session, name) => {
      const sid = session?.id ?? session
      modes.set(sid, name)
      policies.set(sid, PRESETS[name].approval)
    },
  }
  const approval = {
    overrideOf: session => policies.get(session?.id ?? session),
    setPolicy: (agent, mode) => policies.set(agent.session?.id ?? agent.id, mode),
  }
  const sandboxPolicy = {
    resolve: ({ session } = {}) => ({ mode: modes.get(session?.id ?? session) ?? 'workspace-write' }),
  }
  const agentsSvc = {
    get: id => agents.get(id),
    list: () => [...agents.values()],
  }
  const state = {
    mainBotIds: [...mainBotIds],
    bots,
    rooms,
    ...(works ? { works } : {}),
    ...(closedWorks ? { closedWorks } : {}),
  }
  const rt = {
    ctx: { get: name => ({ permissionPresets: presetService, approval, sandboxPolicy, agents: agentsSvc })[name] },
    state,
    isMain: id => state.mainBotIds.includes(id),
    botOf: id => (Object.hasOwn(bots, id) ? bots[id] : undefined),
    roomOf: id => (Object.hasOwn(rooms, id) ? rooms[id] : undefined),
    chatOf: id => bots[id]?.sessionId ?? `${id}-chat`,
    chatOwners: new Map(Object.entries(bots).map(([id, b]) => [b.sessionId ?? `${id}-chat`, id])),
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners: new Map(),
    externalOwners: new Map(),
    externalPastOwners: new Map(),
    groupSessionsOf: () => [],
    selfOf: sid => rt.chatOwners.get(sid) ?? rt.groupOwners.get(sid)?.botId ?? rt.taskOwners.get(sid)?.botId,
    existingCoordDb: () => coordDb,
    resolveAgent: async (sid) => {
      if (!agents.has(sid)) {
        agents.set(sid, {
          id: sid,
          session: {
            id: sid,
            header: {},
            append(type, data) {
              if (type === 'sandbox/mode') modes.set(sid, data.mode)
            },
          },
        })
      }
      return agents.get(sid)
    },
    cancelApprovalReviews: info => cancelled.push(info ?? 'all'),
    warn() {},
  }
  installPermissions(rt)
  return { rt, modes, policies, agents, cancelled }
}

function makeFullRuntime(t, { team, services = {}, llm, extraSetup } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chief-autonomy-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext({ services })
  if (llm) ctx.llm = llm
  const rt = createRuntime(ctx, { home, diagnosticsFile: false })
  extraSetup?.(rt, home)
  t.after(async () => {
    try { rt.existingCoordDb?.()?.close?.() } catch { /* ignore */ }
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return { home, ctx, rt }
}

function fakeStream(reply, { hang = false, failWith } = {}) {
  return async function* stream({ signal }) {
    if (failWith) throw failWith
    if (hang) {
      await new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
      })
    }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

test('1. legacy Chief with undefined/null/empty permission migrates to review while explicit danger-full-access stays', async (t) => {
  for (const initial of [undefined, null, '']) {
    const home = mkdtempSync(join(tmpdir(), 'dsb-chief-mig-'))
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    const statePath = join(home, 'state.json')
    const chief = { id: 'chief', name: 'Chief', createdAt: 1, ...(initial === undefined ? {} : { permission: initial }) }
    writeFileSync(statePath, JSON.stringify({ version: 1, mainBotIds: ['chief'], bots: { chief }, rooms: {} }))
    const ctx = { logger: { warn() {} }, provide() {}, effect() {} }
    const rt = { ctx, home, statePath, autoRoomName: () => 'Room', retitleRoom: async () => {}, warn() {} }
    installStore(rt)
    await rt.load()
    assert.equal(rt.state.bots.chief.permission, 'review')
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).bots.chief.permission, 'review')
  }

  const home = mkdtempSync(join(tmpdir(), 'dsb-chief-mig-full-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const statePath = join(home, 'state.json')
  writeFileSync(statePath, JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    bots: { chief: { id: 'chief', name: 'Chief', permission: 'danger-full-access', createdAt: 1 } },
    rooms: {},
  }))
  const rt = { ctx: { logger: { warn() {} }, provide() {}, effect() {} }, home, statePath, autoRoomName: () => 'Room', retitleRoom: async () => {}, warn() {} }
  installStore(rt)
  await rt.load()
  assert.equal(rt.state.bots.chief.permission, 'danger-full-access')
})

test('2. only Chief catalog includes danger-full-access (Always allow); ordinary Bots and groups reject it', async () => {
  const bots = {
    chief: { id: 'chief', name: 'Chief', sessionId: 's-chief', permission: 'review' },
    worker: { id: 'worker', name: 'Worker', sessionId: 's-worker', permission: 'review' },
  }
  const rooms = {
    r1: { id: 'r1', name: 'Team', members: ['chief', 'worker'], sessions: {} },
  }
  const { rt } = makeFakePermissionsRt({ mainBotIds: ['chief'], bots, rooms })

  const defaultCat = rt.permissionCatalog()
  const workerCat = rt.permissionCatalog('worker')
  const chiefCat = rt.permissionCatalog('chief')
  assert.equal(defaultCat.options.some(o => o.value === 'danger-full-access'), false)
  assert.equal(workerCat.options.some(o => o.value === 'danger-full-access'), false)
  const chiefFull = chiefCat.options.find(o => o.value === 'danger-full-access')
  assert.ok(chiefFull, 'Chief catalog must include danger-full-access')
  assert.equal(chiefFull.name, 'Always allow')

  assert.throws(() => rt.cleanBotPermission('danger-full-access'), /not available for Bots/)
  assert.throws(() => rt.cleanBotPermission('danger-full-access', 'worker'), /not available for Bots/)
  assert.throws(() => rt.cleanBotPermission('custom-full', 'chief'), /not available for Bots/)
  assert.throws(() => rt.cleanBotPermission('auto', 'chief'), /one Session only/)
  assert.throws(() => rt.cleanRoomPermission('danger-full-access'), /not available for Bots/)
  assert.equal(rt.cleanBotPermission('danger-full-access', 'chief'), 'danger-full-access')

  await assert.rejects(rt.setPermission(bots.worker, 'danger-full-access'), /not available for Bots/)
  await assert.rejects(rt.setRoomPermission(rooms.r1, 'danger-full-access'), /not available for Bots/)
  await rt.setPermission(bots.chief, 'danger-full-access')
  assert.equal(bots.chief.permission, 'danger-full-access')
})

test('3. active 1-hop and multi-hop internal Chief delegations inherit Chief mode, exempt authorized dirs, sync live, and fail closed', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-deleg-inherit-'))
  const teamDir = join(root, 'team')
  const projDir = join(root, 'project-alpha')
  mkdirSync(teamDir, { recursive: true })
  mkdirSync(projDir, { recursive: true })
  const dbPath = join(root, 'coord.sqlite')
  const coordDb = openCoordinationDb({ path: dbPath })
  t.after(() => {
    try { coordDb.close() } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  const bots = {
    chief: { id: 'chief', name: 'Chief', sessionId: 's-chief', permission: 'danger-full-access' },
    botA: { id: 'botA', name: 'A', sessionId: 's-a', permission: 'workspace-write', workDir: projDir },
    botB: { id: 'botB', name: 'B', sessionId: 's-b', permission: 'workspace-write', workDir: projDir },
  }
  const { rt, modes, policies, cancelled } = makeFakePermissionsRt({ mainBotIds: ['chief'], bots, coordDb })
  const aAgent = await rt.resolveAgent('s-a')
  const bAgent = await rt.resolveAgent('s-b')
  modes.set('s-a', 'workspace-write')
  policies.set('s-a', 'ask')
  modes.set('s-b', 'workspace-write')
  policies.set('s-b', 'ask')

  // Build Chief -> BotA -> BotB delegation in coordDb.
  const fgChief = coordDb.ensureForegroundWork({ botId: 'chief', sessionId: 's-chief' }).work
  const workA = coordDb.createWork({
    workId: 'w-a', botId: 'botA', kind: 'task', status: 'running',
    parentWorkId: fgChief.workId, originKind: 'bot', sessionId: 's-a', workspaceDir: projDir,
  }).work
  coordDb.createCall({ callId: 'c-a', parentWorkId: fgChief.workId, childWorkId: workA.workId, callerBotId: 'chief', calleeBotId: 'botA', returnAddress: 'fg:chief' })

  const workB = coordDb.createWork({
    workId: 'w-b', botId: 'botB', kind: 'task', status: 'running',
    parentWorkId: workA.workId, originKind: 'bot', sessionId: 's-b', workspaceDir: projDir,
  }).work
  coordDb.createCall({ callId: 'c-b', parentWorkId: workA.workId, childWorkId: workB.workId, callerBotId: 'botA', calleeBotId: 'botB', returnAddress: 'task:w-a' })

  // 1-hop and 2-hop inherit Chief's danger-full-access and exempt projDir outside teamDir.
  const effA = resolveEffectivePermission(rt, { sessionId: 's-a', botId: 'botA' })
  const effB = resolveEffectivePermission(rt, { sessionId: 's-b', botId: 'botB' })
  assert.equal(effA.permission, 'danger-full-access')
  assert.equal(effA.inheritedFromChief, true)
  assert.equal(effB.permission, 'danger-full-access')
  assert.equal(effB.inheritedFromChief, true)
  assert.ok(effB.workspaceDirs.some(d => d.includes('project-alpha')))
  assert.equal(rt.isFullAccessSession(aAgent), true)
  assert.equal(rt.isFullAccessSession(bAgent), true)

  await rt.applyReviewPolicy(bAgent)
  // Keep file sandbox confined to `workspace-write` and approval policy at `'ask'` so
  // `execution-boundary` allows local commands and DSH's ApprovalService delegates asks to us.
  assert.equal(modes.get('s-b'), 'workspace-write')
  assert.equal(policies.get('s-b'), 'ask')

  // Switching Chief back to 'review' immediately tightens active delegated sessions.
  await rt.setPermission(bots.chief, 'review')
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(cancelled.length >= 1)
  assert.equal(resolveEffectivePermission(rt, { sessionId: 's-b', botId: 'botB' }).permission, 'review')
  assert.equal(rt.isFullAccessSession(bAgent), false)
  assert.equal(modes.get('s-b'), 'workspace-write')
  assert.equal(policies.get('s-b'), 'ask')

  // reviewApproval exempts authorized projDir outside teamDir during active Chief delegation.
  let llmCalls = 0
  rt.teamFolder = () => teamDir
  rt.state.prefs = { approvalModel: 'mock/reviewer' }
  rt.defaultBotModel = async () => 'mock/reviewer'
  rt.isBotSession = () => true
  rt.eventsBackwards = async function* () {
    yield { type: 'user/message', seq: 1, data: { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Run tests in project-alpha' }] } }
  }
  rt.ctx.llm = {
    resolveModelInfo: async () => ({ defaultMaxTokens: 1024 }),
    stream: (...args) => {
      llmCalls += 1
      return fakeStream(JSON.stringify({
        risk_level: 'low',
        user_authorization: { level: 'high', evidence: ['u1'] },
        outcome: 'allow',
        rationale: 'Runs tests inside authorized project directory.',
      }))(...args)
    },
  }
  // reviewApproval also exempts authorized task workDir outside teamDir & botB.workDir.
  bots.botB.workDir = teamDir
  const decision = await reviewApproval(rt, {
    request: { toolName: 'bash', callId: 'c1' },
    owner: { sessionId: 's-b', ownerSessionId: 's-b', botId: 'botB', lineageSessionIds: ['s-b'] },
    evidence: { kind: 'tool', tool: 'bash', cwd: projDir, arguments: { command: 'node --test' } },
    validateEvidence: async () => {},
    onModel: () => {},
    signal: new AbortController().signal,
  })
  assert.equal(decision.decision, 'allow')
  assert.equal(llmCalls, 1)
  bots.botB.workDir = projDir

  // Archived session fails closed even while work row is open.
  rt.pastOwners.set('s-b', { botId: 'botB' })
  assert.equal(resolveEffectivePermission(rt, { sessionId: 's-b', botId: 'botB' }).permission, 'workspace-write')
  assert.equal(resolveEffectivePermission(rt, { sessionId: 's-b', botId: 'botB' }).inheritedFromChief, false)
  rt.pastOwners.delete('s-b')

  // Completing workB immediately fails closed and restores static sandbox/policy.
  await rt.setPermission(bots.chief, 'danger-full-access')
  await rt.applyReviewPolicy(bAgent)
  assert.equal(modes.get('s-b'), 'workspace-write')
  const rawSql = new DatabaseSync(dbPath)
  t.after(() => { try { rawSql.close() } catch { /* ignore */ } })
  rawSql.prepare("UPDATE works SET status = 'done' WHERE work_id = 'w-b'").run()
  assert.equal(resolveEffectivePermission(rt, { sessionId: 's-b', botId: 'botB' }).permission, 'workspace-write')
  await rt.applyReviewPolicy(bAgent)
  assert.equal(modes.get('s-b'), 'workspace-write')
  assert.equal(policies.get('s-b'), 'ask')

  // Closed call fails closed even when work stays 'running'.
  const workC = coordDb.createWork({
    workId: 'w-c', botId: 'botB', kind: 'task', status: 'running',
    parentWorkId: workA.workId, originKind: 'bot', sessionId: 's-c',
  }).work
  coordDb.createCall({ callId: 'c-c', parentWorkId: workA.workId, childWorkId: workC.workId, callerBotId: 'botA', calleeBotId: 'botB', returnAddress: 'task:w-a' })
  assert.equal(resolveEffectivePermission(rt, { sessionId: 's-c', botId: 'botB' }).inheritedFromChief, true)
  rawSql.prepare("UPDATE calls SET status = 'done' WHERE call_id = 'c-c'").run()
  assert.equal(resolveEffectivePermission(rt, { sessionId: 's-c', botId: 'botB' }).inheritedFromChief, false)

  // Missing parent and cycle in state.works fail closed.
  const legacyWorks = {
    'lw-root': { id: 'lw-root', from: 'chief', to: 'botA', toSession: 's-la', status: 'running' },
    'lw-child': { id: 'lw-child', from: 'botA', to: 'botB', toSession: 's-lb', parent: 'lw-root', status: 'running' },
    'lw-orphan': { id: 'lw-orphan', from: 'botA', to: 'botB', toSession: 's-lo', parent: 'missing', status: 'running' },
    'lw-cyc-1': { id: 'lw-cyc-1', from: 'botA', to: 'botB', toSession: 's-cyc', parent: 'lw-cyc-2', status: 'running' },
    'lw-cyc-2': { id: 'lw-cyc-2', from: 'botB', to: 'botA', toSession: 's-cyc2', parent: 'lw-cyc-1', status: 'running' },
  }
  const legacyEnv = makeFakePermissionsRt({ mainBotIds: ['chief'], bots, works: legacyWorks, closedWorks: {} })
  assert.equal(resolveEffectivePermission(legacyEnv.rt, { sessionId: 's-lb', botId: 'botB' }).inheritedFromChief, true)
  assert.equal(resolveEffectivePermission(legacyEnv.rt, { sessionId: 's-lo', botId: 'botB' }).inheritedFromChief, false)
  assert.equal(resolveEffectivePermission(legacyEnv.rt, { sessionId: 's-cyc', botId: 'botB' }).inheritedFromChief, false)
  legacyEnv.rt.state.closedWorks['lw-root'] = { id: 'lw-root' }
  assert.equal(resolveEffectivePermission(legacyEnv.rt, { sessionId: 's-lb', botId: 'botB' }).inheritedFromChief, false)
})

test('4. explicit read-only Bot or room NEVER escalates even under danger-full-access Chief', async () => {
  const bots = {
    chief: { id: 'chief', name: 'Chief', sessionId: 's-chief', permission: 'danger-full-access' },
    roBot: { id: 'roBot', name: 'Reader', sessionId: 's-ro', permission: 'read-only' },
    wsBot: { id: 'wsBot', name: 'Writer', sessionId: 's-ws', permission: 'workspace-write' },
  }
  const rooms = {
    roRoom: { id: 'roRoom', name: 'Audit Room', members: ['chief', 'wsBot'], permission: 'read-only', sessions: { wsBot: 's-ws-room' } },
  }
  const works = {
    w1: { id: 'w1', from: 'chief', to: 'roBot', toSession: 's-ro', status: 'running' },
    w2: { id: 'w2', from: 'chief', to: 'wsBot', toSession: 's-ws-room', status: 'running' },
  }
  const { rt, modes } = makeFakePermissionsRt({ mainBotIds: ['chief'], bots, rooms, works })
  rt.groupOwners.set('s-ws-room', { roomId: 'roRoom', botId: 'wsBot' })
  const roAgent = await rt.resolveAgent('s-ro')
  const roomAgent = await rt.resolveAgent('s-ws-room')
  modes.set('s-ro', 'read-only')
  modes.set('s-ws-room', 'read-only')

  assert.equal(resolveEffectivePermission(rt, { sessionId: 's-ro', botId: 'roBot' }).permission, 'read-only')
  assert.equal(resolveEffectivePermission(rt, { sessionId: 's-ro', botId: 'roBot' }).inheritedFromChief, false)
  assert.equal(rt.isFullAccessSession(roAgent), false)
  await rt.applyReviewPolicy(roAgent)
  assert.equal(modes.get('s-ro'), 'read-only')

  assert.equal(resolveEffectivePermission(rt, { sessionId: 's-ws-room', botId: 'wsBot', roomId: 'roRoom' }).permission, 'read-only')
  assert.equal(rt.isFullAccessSession(roomAgent), false)
  await rt.applyReviewPolicy(roomAgent)
  assert.equal(modes.get('s-ws-room'), 'read-only')
})

test('5. external entry sessions and descendants never inherit Chief or invoke Chief DM review', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-ext-iso-'))
  const projDir = join(root, 'proj')
  mkdirSync(projDir, { recursive: true })
  const coordDb = openCoordinationDb({ path: join(root, 'coord.sqlite') })
  t.after(() => {
    try { coordDb.close() } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  const bots = {
    chief: { id: 'chief', name: 'Chief', sessionId: 's-chief', permission: 'danger-full-access' },
    entry: { id: 'entry', name: 'Entry', sessionId: 's-entry', permission: 'review', externalAccess: true },
    sub: { id: 'sub', name: 'Sub', sessionId: 's-sub', permission: 'workspace-write' },
  }
  const { rt } = makeFakePermissionsRt({ mainBotIds: ['chief'], bots, coordDb })
  rt.externalOwners.set('s-ext-root', { botId: 'entry', role: 'root', threadId: 't1', rootWorkId: 'w-ext-root' })
  rt.externalPastOwners.set('s-ext-past', { botId: 'entry', role: 'root', threadId: 't0', rootWorkId: 'w-ext-past' })

  const extRoot = coordDb.createWork({
    workId: 'w-ext-root', botId: 'entry', kind: 'task', status: 'running',
    originKind: 'external', sessionId: 's-ext-root', externalRunId: 'run-1',
  }).work
  coordDb.createWork({
    workId: 'w-ext-child', botId: 'sub', kind: 'task', status: 'running',
    parentWorkId: extRoot.workId, originKind: 'bot', sessionId: 's-ext-child',
  })

  assert.equal(resolveEffectivePermission(rt, { sessionId: 's-ext-root', botId: 'entry' }).external, true)
  assert.equal(resolveEffectivePermission(rt, { sessionId: 's-ext-root', botId: 'entry' }).inheritedFromChief, false)
  assert.equal(resolveEffectivePermission(rt, { sessionId: 's-ext-past', botId: 'entry' }).external, true)
  assert.equal(resolveEffectivePermission(rt, { sessionId: 's-ext-child', botId: 'sub' }).external, true)
  assert.equal(resolveEffectivePermission(rt, { sessionId: 's-ext-child', botId: 'sub' }).permission, 'workspace-write')

  // External DM never triggers Chief scope review even for a valid local directory.
  assert.equal(isChiefDmScopeEligible(rt, {
    owner: { botId: 'entry', sessionId: 's-ext-root', ownerSessionId: 's-ext-root' },
    request: { toolName: 'working_directory' },
    evidence: { kind: 'folder', path: projDir },
  }), false)
})

test('6. all 4 Ticket-04 hard red lines still intercept under inherited danger-full-access delegation', async (t) => {
  const stack = await createRealPermissionStack(t)
  const root = mkdtempSync(join(tmpdir(), 'dsb-redline-inherit-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const projDir = join(root, 'repo')
  mkdirSync(projDir, { recursive: true })
  const workerSession = await stack.makeSession('s-worker', 'workspace-write')
  const chiefSession = await stack.makeSession('s-chief', 'danger-full-access')
  const agentsMap = new Map([
    ['s-chief', { id: 's-chief', session: chiefSession }],
    ['s-worker', { id: 's-worker', session: workerSession }],
  ])

  const { rt, ctx } = makeFullRuntime(t, {
    team: {
      version: 1,
      mainBotIds: ['chief'],
      revision: 1,
      bots: {
        chief: { id: 'chief', sessionId: 's-chief', name: 'Chief', permission: 'danger-full-access', instructions: '', createdAt: 1 },
        worker: { id: 'worker', sessionId: 's-worker', name: 'Worker', permission: 'review', workDir: projDir, instructions: '', createdAt: 2 },
      },
      rooms: {},
      works: {
        'w-1': { id: 'w-1', from: 'chief', to: 'worker', toSession: 's-worker', status: 'running', workspaceDir: projDir },
      },
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    },
    services: {
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      agents: stack.agentsOf(agentsMap),
    },
  })
  await rt.load()

  const workerAgent = agentsMap.get('s-worker')
  assert.equal(rt.isFullAccessSession(workerAgent), true)

  // Routine non-red-line opt-in action auto-allows and logs chief-inherited-allow.
  const allowed = await rt.requestActionApproval(
    { agent: workerAgent, toolName: 'write', reason: 'routine edit' },
    { kind: 'tool', tool: 'write' },
    { allowFullAccess: true },
  )
  assert.equal(allowed, 'allowed-once')
  assert.ok((rt.state.approvalReviews ?? []).some(r => r.reasonCode === 'chief-inherited-allow' && r.botId === 'worker'))

  // Isolate approvals.js's tools/execute gate directly (without host-guard masking it)
  // while keeping the real permission stack + inherited danger-full-access delegation.
  const apprListeners = new Map()
  const apprDisposers = []
  const apprCtx = {
    on(name, fn, opts) {
      const prev = apprListeners.get(name) ?? []
      apprListeners.set(name, opts?.prepend ? [fn, ...prev] : [...prev, fn])
      return () => {}
    },
    emit() {},
    effect(fn) { apprDisposers.push(fn()) },
    get: name => ({ permissionPresets: stack.permissionPresets, sandboxPolicy: stack.sandboxPolicy, approval: stack.approval, agents: stack.agentsOf(agentsMap) })[name],
  }
  const apprRt = {
    home: root,
    dshHome: join(root, '.dsh'),
    ctx: apprCtx,
    state: {
      mainBotIds: ['chief'],
      prefs: {},
      approvalReviews: [],
      teamWorkDir: projDir,
      works: {
        'w-1': { id: 'w-1', from: 'chief', to: 'worker', toSession: 's-worker', status: 'running', workspaceDir: projDir },
      },
    },
    isMain: id => id === 'chief',
    chatOwners: new Map([['s-chief', 'chief'], ['s-worker', 'worker']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    externalOwners: new Map(),
    externalPastOwners: new Map(),
    selfOf: sid => (sid === 's-chief' ? 'chief' : sid === 's-worker' ? 'worker' : undefined),
    botOf: id => (id === 'chief'
      ? { id: 'chief', sessionId: 's-chief', name: 'Chief', permission: 'danger-full-access' }
      : id === 'worker'
        ? { id: 'worker', sessionId: 's-worker', name: 'Worker', permission: 'review', workDir: projDir }
        : undefined),
    roomOf: () => undefined,
    sessionFolder: session => session?.header?.cwd ?? projDir,
    save: async () => {},
    warn() {},
  }
  installPermissions(apprRt)
  installApprovals(apprRt)
  t.after(() => apprDisposers.forEach(fn => fn?.()))

  const runApprExecute = (exec) => {
    const chain = [...(apprListeners.get('tools/execute') ?? [])]
    const dispatch = (i) => {
      if (i >= chain.length) return Promise.resolve('ran')
      const fn = chain[i]
      if (fn.length < 2) { fn(exec); return dispatch(i + 1) }
      return Promise.resolve(fn(exec, () => dispatch(i + 1)))
    }
    return dispatch(0)
  }

  assert.equal(apprRt.isFullAccessSession(workerAgent), true)
  // Full runtime also blocks rm -rf / deterministically.
  const fullChain = [...(ctx.listeners.get('tools/execute') ?? [])]
  await assert.rejects(
    (() => {
      const dispatch = (i) => {
        if (i >= fullChain.length) return Promise.resolve('ran')
        const fn = fullChain[i]
        const exec = { agent: workerAgent, name: 'bash', callId: 'full-floor', arguments: { command: 'rm -rf /' } }
        if (fn.length < 2) { fn(exec); return dispatch(i + 1) }
        return Promise.resolve(fn(exec, () => dispatch(i + 1)))
      }
      return dispatch(0)
    })(),
    /(hard floor|API token)/i,
  )

  // Hard floor deletion (root/home) refuses deterministically in approvals.js and logs hard-denied.
  for (const cmd of ['rm -rf /', `rm -rf ${homedir()}`]) {
    await assert.rejects(
      runApprExecute({ agent: workerAgent, name: 'bash', callId: `floor-${cmd}`, arguments: { command: cmd } }),
      /hard floor/i,
    )
  }
  assert.ok((apprRt.state.approvalReviews ?? []).some(r => r.reasonCode === 'hard-denied'))

  // All 4 bypass-immune hard red lines open localHumanOnly cards under inherited danger-full-access.
  const openedCards = []
  const off = apprRt.onApproval((kind, entry) => {
    if (kind === 'open') {
      openedCards.push(entry)
      queueMicrotask(() => {
        assert.equal(apprRt.isLocalOnlyApproval(entry.id), true)
        apprRt.answerApproval(entry.id, 'reject', { channel: 'local' })
      })
    }
  })
  t.after(off)

  const redLineCalls = [
    { name: 'bash', args: { command: 'rm -rf ./tmp/scratch' }, expected: 'red-line-destructive-write' },
    { name: 'bash', args: { command: 'git branch -D feature-x' }, expected: 'red-line-destructive-write' },
    { name: 'write', args: { file_path: join(homedir(), '.ssh', 'config'), content: 'Host x' }, expected: 'red-line-destructive-write' },
    { name: 'bash', args: { command: 'git push origin main' }, expected: 'red-line-external-publish' },
    { name: 'request_secret', args: { name: 'API_KEY', reason: 'test' }, expected: 'red-line-account-auth' },
    { name: 'save_capability', args: { name: 'ext', kind: 'mcp', command: 'npx', args: ['foo'] }, expected: 'red-line-extension-automation' },
    { name: 'plugin_manager', args: { action: 'install_bundle', target: 'some-plugin' }, expected: 'red-line-extension-automation' },
    { name: 'schedule_script', args: { action: 'create', title: 'Job', script: 'return true' }, expected: 'red-line-extension-automation' },
  ]
  for (let i = 0; i < redLineCalls.length; i += 1) {
    const item = redLineCalls[i]
    await assert.rejects(
      runApprExecute({ agent: workerAgent, name: item.name, callId: `rl-${i}`, arguments: item.args }),
      err => err?.message?.includes(item.expected),
      `expected ${item.expected} for ${item.name} ${JSON.stringify(item.args)}`,
    )
  }
  assert.equal(openedCards.length, redLineCalls.length)
})

test('7. non-external ordinary-Bot DM routine scope block runs Chief review and falls back safely on unavailability/timeout/missing auth', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-chief-dm-'))
  const projDir = join(root, 'ordinary-project')
  mkdirSync(projDir, { recursive: true })
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

  const makeEnv = ({ events, streamImpl, chiefModel = 'mock/chief' } = {}) => {
    const bots = {
      chief: { id: 'chief', name: 'Chief', sessionId: 's-chief', permission: 'review', ...(chiefModel ? { model: chiefModel } : {}) },
      worker: { id: 'worker', name: 'Worker', sessionId: 's-worker', permission: 'review' },
    }
    const { rt } = makeFakePermissionsRt({ mainBotIds: ['chief'], bots })
    rt.state.prefs = {}
    rt.isSharedCapabilityPoolAdmitted = name => (name === 'good-skill'
      ? { admitted: true, item: { name, kind: 'skill' } }
      : { admitted: false, code: 'disabled', reason: 'disabled' })
    rt.eventsBackwards = async function* () {
      for (const ev of [...(events ?? [])].reverse()) yield ev
    }
    rt.resolveAgent = async id => ({ id, session: { id }, inbox: { nextStep: [], nextTurn: [] } })
    if (streamImpl) {
      rt.ctx.llm = {
        resolveModelInfo: async () => ({ defaultMaxTokens: 1024 }),
        stream: streamImpl,
      }
    }
    return rt
  }

  const verifiedUserEvents = [
    { type: 'user/message', seq: 1, data: { id: 'u-msg-1', source: { kind: 'user' }, content: [{ type: 'text', text: `Please work in ${projDir} and use good-skill.` }] } },
  ]
  const owner = { sessionId: 's-worker', ownerSessionId: 's-worker', botId: 'worker', lineageSessionIds: ['s-worker'] }

  // Approved folder scope.
  const okRt = makeEnv({
    events: verifiedUserEvents,
    streamImpl: fakeStream(JSON.stringify({
      risk_level: 'low',
      user_authorization: { level: 'high', evidence: ['u1'] },
      outcome: 'allow',
      rationale: 'User explicitly authorized the local project directory.',
    })),
  })
  const dirDecision = await reviewChiefDmScope(okRt, {
    request: { toolName: 'working_directory', callId: 'c1' },
    owner,
    evidence: { kind: 'folder', path: projDir },
    signal: new AbortController().signal,
  })
  assert.equal(dirDecision.decision, 'allow')
  assert.equal(dirDecision.reasonCode, 'chief-dm-approved')
  assert.equal(dirDecision.actor, 'chief')

  // Approved enabled-pool capability scope.
  const capDecision = await reviewChiefDmScope(okRt, {
    request: { toolName: 'attach_capability', callId: 'c2' },
    owner,
    evidence: { kind: 'capability', capabilities: ['good-skill'] },
    signal: new AbortController().signal,
  })
  assert.equal(capDecision.decision, 'allow')
  assert.equal(capDecision.reasonCode, 'chief-dm-approved')

  // Disallowed dir (~/.ssh) and disabled/unapproved capability stay strictly ineligible.
  assert.equal(isChiefDmScopeEligible(okRt, { owner, request: { toolName: 'working_directory' }, evidence: { kind: 'folder', path: join(homedir(), '.ssh') } }), false)
  assert.equal(isChiefDmScopeEligible(okRt, { owner, request: { toolName: 'attach_capability' }, evidence: { kind: 'capability', capabilities: ['disabled-cap'] } }), false)
  // Guard contract shape: `{ ok: true }` without `admitted: true` must not pass.
  const wrongShapeRt = makeEnv({ events: verifiedUserEvents })
  wrongShapeRt.isSharedCapabilityPoolAdmitted = () => ({ ok: true })
  assert.equal(isChiefDmScopeEligible(wrongShapeRt, { owner, request: { toolName: 'attach_capability' }, evidence: { kind: 'capability', capabilities: ['good-skill'] } }), false)
  assert.equal(isChiefDmScopeEligible(okRt, { owner, request: { toolName: 'plugin_manager' }, evidence: { kind: 'capability', capabilities: ['good-skill'] } }), false)
  assert.equal(isChiefDmScopeEligible(okRt, { owner, request: { toolName: 'working_directory', localHumanOnly: true }, evidence: { kind: 'folder', path: projDir } }), false)

  // Missing verified source: "user" authorization falls back to manual.
  const noUserRt = makeEnv({
    events: [{ type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'I suggest opening that dir' }] } } }],
    streamImpl: fakeStream(JSON.stringify({ risk_level: 'low', user_authorization: { level: 'high', evidence: [] }, outcome: 'allow', rationale: 'x' })),
  })
  await assert.rejects(
    reviewChiefDmScope(noUserRt, { request: { toolName: 'working_directory' }, owner, evidence: { kind: 'folder', path: projDir }, signal: new AbortController().signal }),
    err => err?.code === 'authorization-insufficient',
  )

  // Model unavailable falls back to manual.
  const noModelRt = makeEnv({ events: verifiedUserEvents, chiefModel: null })
  await assert.rejects(
    reviewChiefDmScope(noModelRt, { request: { toolName: 'working_directory' }, owner, evidence: { kind: 'folder', path: projDir }, signal: new AbortController().signal }),
    err => err?.code === 'model-unavailable',
  )

  // Timeout aborts cleanly and falls back to manual via approvals.js.
  const slowController = new AbortController()
  const slowRt = makeEnv({ events: verifiedUserEvents, streamImpl: fakeStream('', { hang: true }) })
  const slowPromise = reviewChiefDmScope(slowRt, { request: { toolName: 'working_directory' }, owner, evidence: { kind: 'folder', path: projDir }, signal: slowController.signal })
  setTimeout(() => slowController.abort(new DOMException('timed out', 'TimeoutError')), 15)
  await assert.rejects(slowPromise, err => err?.code === 'cancelled')

  // End-to-end approvals.js flow: approved Chief DM scope writes chief-dm-approved audit;
  // unavailable Chief model opens a local human approval card.
  const e2eCases = [
    { name: 'approved', chiefModel: 'mock/chief', streamImpl: fakeStream(JSON.stringify({ risk_level: 'low', user_authorization: { level: 'high', evidence: ['u1'] }, outcome: 'allow', rationale: 'Authorized.' })) },
    { name: 'fallback-manual', chiefModel: null },
  ]
  for (const tc of e2eCases) {
    const apprListeners = new Map()
    const apprDisposers = []
    const e2eRt = {
      home: join(root, 'bot-home'),
      dshHome: join(root, '.dsh'),
      state: { mainBotIds: ['chief'], prefs: {}, approvalReviews: [] },
      isMain: id => id === 'chief',
      botOf: id => (id === 'chief'
        ? { id: 'chief', name: 'Chief', permission: 'review', ...(tc.chiefModel ? { model: tc.chiefModel } : {}) }
        : id === 'worker'
          ? { id: 'worker', name: 'Worker', permission: 'review' }
          : undefined),
      roomOf: () => undefined,
      chatOwners: new Map([['s-worker', 'worker']]),
      groupOwners: new Map(),
      pastOwners: new Map(),
      externalOwners: new Map(),
      externalPastOwners: new Map(),
      selfOf: sid => (sid === 's-worker' ? 'worker' : undefined),
      resolveAgent: async id => ({ id, session: { id }, inbox: { nextStep: [], nextTurn: [] } }),
      eventsBackwards: async function* () { for (const ev of [...verifiedUserEvents].reverse()) yield ev },
      save: async () => {},
      warn() {},
      ctx: {
        on(name, fn, opts) {
          const prev = apprListeners.get(name) ?? []
          apprListeners.set(name, opts?.prepend ? [fn, ...prev] : [...prev, fn])
          return () => {}
        },
        emit() {},
        effect(fn) { apprDisposers.push(fn()) },
        get: name => (name === 'approval'
          ? { request: r => apprListeners.get('approval/request')[0](r, () => new Promise(() => {})) }
          : undefined),
        ...(tc.streamImpl ? { llm: { resolveModelInfo: async () => ({ defaultMaxTokens: 1024 }), stream: tc.streamImpl } } : {}),
      },
    }
    installPermissions(e2eRt)
    installApprovals(e2eRt)
    t.after(() => apprDisposers.forEach(fn => fn?.()))
    const req = { agent: { id: 's-worker', session: { id: 's-worker', header: {} } }, toolName: 'working_directory', callId: `dm-${tc.name}`, reason: 'Open folder' }
    if (tc.name === 'approved') {
      const seen = []
      const off = e2eRt.onApproval((kind, entry) => seen.push({ kind, status: entry?.review?.status, code: entry?.review?.reasonCode }))
      const outcome = await Promise.race([
        e2eRt.requestActionApproval(req, { kind: 'folder', path: projDir }),
        new Promise((_, reject) => setTimeout(() => reject(new Error(`approved hung: ${JSON.stringify(seen)}`)), 500)),
      ])
      off()
      assert.equal(outcome, 'allowed-once')
      await new Promise(resolve => setImmediate(resolve))
      assert.ok((e2eRt.state.approvalReviews ?? []).some(r => r.reasonCode === 'chief-dm-approved' && r.actor === 'chief' && r.botId === 'worker'))
    } else {
      let opened
      const off = e2eRt.onApproval((kind, entry) => {
        if (kind === 'open' && entry.review?.status === 'manual') {
          opened = entry
          queueMicrotask(() => e2eRt.answerApproval(entry.id, 'reject', { channel: 'local' }))
        } else if (kind === 'updated' && entry.review?.status === 'manual') {
          opened = entry
          queueMicrotask(() => e2eRt.answerApproval(entry.id, 'reject', { channel: 'local' }))
        }
      })
      const outcome = await e2eRt.requestActionApproval(req, { kind: 'folder', path: projDir })
      off()
      assert.equal(outcome, 'rejected')
      assert.equal(opened?.review?.reasonCode, 'model-unavailable')
      assert.equal(e2eRt.isLocalOnlyApproval(opened.id), true)
    }
  }
})

test('8. PermissionPicker catalog separation, ApprovalSettings empty/populated rendering, and zh-TW labels', () => {
  const ordinaryCat = {
    defaultPreset: 'review',
    options: [
      { value: 'read-only', name: 'Read only' },
      { value: 'workspace-write', name: 'Workspace' },
      { value: 'review', name: 'Review for me' },
    ],
  }
  const chiefCat = {
    defaultPreset: 'review',
    options: [
      ...ordinaryCat.options,
      { value: 'danger-full-access', name: 'Always allow' },
    ],
  }
  const ordGroups = orderedPermissionOptions(ordinaryCat.options)
  const chiefGroups = orderedPermissionOptions(chiefCat.options)
  assert.equal(ordGroups.danger.length, 0)
  assert.equal(chiefGroups.danger.length, 1)
  assert.equal(chiefGroups.danger[0].value, 'danger-full-access')
  assert.equal(presetDanger('danger-full-access'), true)
  assert.equal(presetName('danger-full-access', chiefCat), 'Always allow')

  const zhTw = convertDict(ZH)
  assert.equal(zhTw['Always allow'], '始終允許')
  assert.ok(zhTw['Inherited allow'])
  assert.ok(zhTw['Chief approved'])
  assert.ok(zhTw['Red line manual'])
  assert.ok(zhTw['No approval reviews yet.'])

  const Card = ({ title, children }) => h('section', { 'data-card': title }, h('h3', null, title), children)
  const emptyHtml = renderToStaticMarkup(h(ApprovalSettings, {
    target: { id: 'worker' },
    roster: { approvalReviews: [] },
    Card,
  }))
  assert.match(emptyHtml, /Recent approval reviews/)
  assert.match(emptyHtml, /No approval reviews yet\./)

  const populatedEntries = [
    { id: '1', botId: 'worker', tool: 'write', outcome: 'allow', reasonCode: 'chief-inherited-allow', reason: 'Allowed under Chief delegation.', at: Date.now() },
    { id: '2', botId: 'worker', tool: 'update_bot', outcome: 'allow', reasonCode: 'chief-direct-provision', reason: 'Assigned project dir.', at: Date.now() },
    { id: '3', botId: 'worker', tool: 'working_directory', outcome: 'allow', reasonCode: 'chief-dm-approved', reason: 'Verified DM user message.', at: Date.now() },
    { id: '4', botId: 'worker', tool: 'bash', outcome: 'manual', reasonCode: 'red-line-external-publish', reason: 'Hard red line.', at: Date.now() },
    { id: '5', botId: 'worker', tool: 'bash', outcome: 'reject', reasonCode: 'hard-denied', reason: 'Blocked by hard safety rule.', at: Date.now() },
  ]
  assert.equal(reviewBadgeLabel(populatedEntries[0]), 'Inherited allow')
  assert.equal(reviewBadgeLabel(populatedEntries[1]), 'Chief provisioned')
  assert.equal(reviewBadgeLabel(populatedEntries[2]), 'Chief approved')
  assert.equal(reviewBadgeLabel(populatedEntries[3]), 'Red line manual')
  assert.equal(reviewBadgeLabel(populatedEntries[4]), 'Hard denied')
  const populatedHtml = renderToStaticMarkup(h(ApprovalSettings, {
    target: { id: 'worker' },
    roster: { approvalReviews: populatedEntries },
    Card,
  }))
  assert.match(populatedHtml, /Inherited allow/)
  assert.match(populatedHtml, /Chief provisioned/)
  assert.match(populatedHtml, /Chief approved/)
  assert.match(populatedHtml, /Red line manual/)
  assert.match(populatedHtml, /Hard denied/)
})

test('9. ordinary-Bot direct-DM attach_capability and propose_bot_config invoke Chief DM scope review and fall back cleanly', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-dm-tools-'))
  const projDir = join(root, 'repo-dm')
  mkdirSync(projDir, { recursive: true })
  const home = join(root, 'bot-home')
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

  let dmEvents = [
    { type: 'user/message', seq: 1, data: { id: 'u-1', source: { kind: 'user' }, content: [{ type: 'text', text: `Please attach good-skill and switch working dir to ${projDir}.` }] } },
  ]
  const ctx = fakeContext()
  ctx.llm = {
    resolveModelInfo: async () => ({ defaultMaxTokens: 1024 }),
    stream: fakeStream(JSON.stringify({
      risk_level: 'low',
      user_authorization: { level: 'high', evidence: ['u1'] },
      outcome: 'allow',
      rationale: 'User explicitly authorized both scope changes in DM.',
    })),
  }
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    revision: 1,
    bots: {
      chief: { id: 'chief', sessionId: 's-chief', name: 'Chief', permission: 'review', model: 'mock/chief', instructions: '', createdAt: 1 },
      worker: { id: 'worker', sessionId: 's-worker', name: 'Worker', permission: 'review', model: 'mock/worker', instructions: '', createdAt: 2 },
    },
    rooms: {},
    capabilities: {
      items: {
        'good-skill': { name: 'good-skill', kind: 'skill', description: 'Safe skill', instructions: 'Audit carefully.' },
        'second-skill': { name: 'second-skill', kind: 'skill', description: 'Another safe skill', instructions: 'Review carefully.' },
      },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const rt = createRuntime(ctx, { home, diagnosticsFile: false })
  await rt.load()
  rt.resolveAgent = async id => ({ id, session: { id }, inbox: { nextStep: [], nextTurn: [] } })
  rt.eventsBackwards = async function* () {
    for (const ev of [...dmEvents].reverse()) yield ev
  }
  rt.isFolder = async () => true
  t.after(async () => {
    try { rt.existingCoordDb?.()?.close?.() } catch { /* ignore */ }
    await ctx.dispose()
  })

  const toolByName = name => rt.teamTools.find(tool => tool.name === name)
  const workerExec = (name, callId) => ({ agent: { id: 's-worker', session: { id: 's-worker', header: {} } }, name, callId, signal: new AbortController().signal })

  // 1) attach_capability with verified DM user authorization approves directly with 0 cards.
  const attachOut = await toolByName('attach_capability').execute({ name: 'good-skill', reason: 'user asked' }, workerExec('attach_capability', 'ac-1'))
  assert.match(attachOut, /Chief verified your authorization and attached good-skill/)
  assert.ok(rt.botOf('worker').capabilities?.includes('good-skill'))
  assert.equal(Object.values(rt.state.configProposals ?? {}).flat().filter(p => p?.status === 'pending').length, 0)
  assert.ok((rt.state.approvalReviews ?? []).some(r => r.tool === 'attach_capability' && r.reasonCode === 'chief-dm-approved' && r.botId === 'worker'))

  // 2) propose_bot_config (directory-only) with verified DM user authorization updates workDir directly with 0 cards.
  const dirOut = await toolByName('propose_bot_config').execute({ changes: { workDir: projDir }, reason: 'user asked' }, workerExec('propose_bot_config', 'pc-1'))
  assert.match(dirOut, /Chief verified your authorization and updated Worker's folders/)
  assert.equal(rt.botOf('worker').workDir, realpathSync(projDir))
  assert.equal(Object.values(rt.state.configProposals ?? {}).flat().filter(p => p?.status === 'pending').length, 0)
  assert.ok((rt.state.approvalReviews ?? []).some(r => r.tool === 'propose_bot_config' && r.reasonCode === 'chief-dm-approved' && r.botId === 'worker'))

  // 3) Missing verified source: "user" authorization falls back to pending confirmation card.
  dmEvents = [
    { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'I want good-skill again.' }] } } },
  ]
  const fallbackOut = await toolByName('attach_capability').execute({ name: 'second-skill', reason: 'no user auth' }, workerExec('attach_capability', 'ac-2'))
  assert.notEqual(typeof fallbackOut === 'string' && fallbackOut.includes('Chief verified your authorization'), true)
  assert.ok(Object.values(rt.state.configProposals ?? {}).flat().some(p => p?.status === 'pending'), `expected pending proposal, got: ${fallbackOut}`)
})

test('10. isSharedCapabilityPoolAdmitted and directProvisionCapabilities support builtin packs and reject packs with disabled members', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-pack-admit-'))
  const home = join(root, 'bot-home')
  mkdirSync(home, { recursive: true })
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['chief'],
    revision: 1,
    bots: {
      chief: { id: 'chief', sessionId: 's-chief', name: 'Chief', permission: 'review', instructions: '', createdAt: 1 },
      worker: { id: 'worker', sessionId: 's-worker', name: 'Worker', permission: 'review', instructions: '', createdAt: 2 },
    },
    rooms: {},
    capabilities: {
      items: {
        'skill-a': { name: 'skill-a', kind: 'skill', description: 'A', instructions: 'Use A.' },
        'skill-b': { name: 'skill-b', kind: 'skill', description: 'B', instructions: 'Use B.' },
        'skill-off': { name: 'skill-off', kind: 'skill', description: 'Off', instructions: 'Disabled.', disabled: true },
        'good-pack': { name: 'good-pack', kind: 'pack', description: 'Good pack', capabilities: ['skill-a', 'skill-b'] },
        'bad-pack': { name: 'bad-pack', kind: 'pack', description: 'Bad pack', capabilities: ['skill-a', 'skill-off'] },
      },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, diagnosticsFile: false })
  await rt.load()
  t.after(async () => {
    try { rt.existingCoordDb?.()?.close?.() } catch { /* ignore */ }
    await ctx.dispose()
  })
  // store.js strips legacy kind:'pack' entries on disk load; inject builtin-style packs after load.
  rt.state.capabilities.items['good-pack'] = { name: 'good-pack', kind: 'pack', description: 'Good pack', capabilities: ['skill-a', 'skill-b'] }
  rt.state.capabilities.items['bad-pack'] = { name: 'bad-pack', kind: 'pack', description: 'Bad pack', capabilities: ['skill-a', 'skill-off'] }

  assert.equal(rt.isSharedCapabilityPoolAdmitted('good-pack').admitted, true)
  assert.equal(rt.isSharedCapabilityPoolAdmitted('bad-pack').admitted, false)
  await assert.rejects(
    rt.directProvisionCapabilities('worker', ['bad-pack'], { actorId: 'chief', sessionId: 's-chief' }),
    /disabled/i,
  )
  const res = await rt.directProvisionCapabilities('worker', ['good-pack'], { actorId: 'chief', sessionId: 's-chief' })
  assert.deepEqual(res.attached.sort(), ['skill-a', 'skill-b'])
  assert.ok(rt.botOf('worker').capabilities?.includes('skill-a'))
  assert.ok(rt.botOf('worker').capabilities?.includes('skill-b'))
})

test('11. regression: inherited Always allow runs local bash through execution-boundary + approvals while blocking git push', async (t) => {
  const { executionBoundaryRefusal } = await import('../src/host/execution-boundary.js')
  const stack = await createRealPermissionStack(t)
  const root = mkdtempSync(join(tmpdir(), 'dsb-e2e-deleg-'))
  const projDir = join(root, 'repo')
  mkdirSync(projDir, { recursive: true })
  const workerSession = await stack.makeSession('s-worker', 'workspace-write', { cwd: projDir })
  const chiefSession = await stack.makeSession('s-chief', 'danger-full-access', { cwd: projDir })
  const coordDb = openCoordinationDb({ path: join(root, 'coord.sqlite') })
  t.after(() => {
    try { coordDb.close() } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  const chiefAgent = { id: 's-chief', session: chiefSession }
  const workerAgent = { id: 's-worker', session: workerSession }
  const agentsMap = new Map([['s-chief', chiefAgent], ['s-worker', workerAgent]])

  const apprListeners = new Map()
  const apprDisposers = []
  const apprCtx = {
    on(name, fn, opts) {
      const prev = apprListeners.get(name) ?? []
      apprListeners.set(name, opts?.prepend ? [fn, ...prev] : [...prev, fn])
      return () => {}
    },
    emit() {},
    effect(fn) { apprDisposers.push(fn()) },
    get: name => ({
      permissionPresets: stack.permissionPresets,
      sandboxPolicy: stack.sandboxPolicy,
      approval: stack.approval,
      agents: stack.agentsOf(agentsMap),
      workingDirectory: { ensure: async () => projDir },
      shell: { resolve: spec => ({ ...spec, workdir: spec.workdir ?? projDir }) },
      fs: {
        resolve: async p => p,
        stat: async () => ({ type: 'directory' }),
        processPath: p => p,
      },
    })[name],
  }
  const apprRt = {
    home: root,
    dshHome: join(root, '.dsh'),
    ctx: apprCtx,
    coordDb,
    existingCoordDb: () => coordDb,
    guarded: async () => false,
    state: {
      mainBotIds: ['chief'],
      prefs: {},
      approvalReviews: [],
      teamWorkDir: projDir,
      works: {},
    },
    isMain: id => id === 'chief',
    chatOwners: new Map([['s-chief', 'chief'], ['s-worker', 'worker']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    externalOwners: new Map(),
    externalPastOwners: new Map(),
    selfOf: sid => (sid === 's-chief' ? 'chief' : sid === 's-worker' ? 'worker' : undefined),
    botOf: id => (id === 'chief'
      ? { id: 'chief', sessionId: 's-chief', name: 'Chief', permission: 'danger-full-access' }
      : id === 'worker'
        ? { id: 'worker', sessionId: 's-worker', name: 'Worker', permission: 'review', workDir: projDir }
        : undefined),
    roomOf: () => undefined,
    sessionFolder: session => session?.header?.cwd ?? projDir,
    save: async () => {},
    warn() {},
  }
  installPermissions(apprRt)
  installApprovals(apprRt)
  const offBus = stack.dsh.on('approval/request', (req, next) => {
    const list = apprListeners.get('approval/request') ?? []
    const run = i => (i >= list.length ? next() : list[i](req, () => run(i + 1)))
    return run(0)
  }, { prepend: true })
  t.after(() => {
    offBus?.()
    apprDisposers.forEach(fn => fn?.())
  })

  const fgChief = coordDb.ensureForegroundWork({ botId: 'chief', sessionId: 's-chief' }).work
  const workW = coordDb.createWork({
    workId: 'w-exec', botId: 'worker', kind: 'task', status: 'running',
    parentWorkId: fgChief.workId, originKind: 'bot', sessionId: 's-worker', workspaceDir: projDir,
  }).work
  coordDb.createCall({ callId: 'c-exec', parentWorkId: fgChief.workId, childWorkId: workW.workId, callerBotId: 'chief', calleeBotId: 'worker', returnAddress: 'fg:chief' })

  await apprRt.applyReviewPolicy(workerAgent)
  assert.equal(stack.sandboxPolicy.resolve({ session: workerSession }).mode, 'workspace-write')
  assert.notEqual(stack.approval.overrideOf(workerSession), 'never')
  assert.equal(apprRt.isFullAccessSession(workerAgent), true)

  // Real execution-boundary allows local bash commands (sandbox stayed workspace-write).
  const execRefusal = await executionBoundaryRefusal(apprRt, 's-worker', {
    name: 'bash',
    arguments: { command: 'npm test' },
    agent: workerAgent,
  })
  assert.equal(execRefusal, undefined)

  const runPreExec = (exec) => {
    const list = apprListeners.get('tools/pre-execute') ?? []
    const run = i => (i >= list.length ? Promise.resolve({ kind: 'allow' }) : list[i](exec, () => run(i + 1)))
    return run(0)
  }
  const cards = []
  const off = apprRt.onApproval((kind, entry) => { if (kind === 'open') cards.push(entry) })
  t.after(off)

  // Routine local bash via real ApprovalService resolves allowed-once silently.
  await runPreExec({ name: 'bash', callId: 'c-routine', agent: workerAgent, arguments: { command: 'npm test' } })
  const routineOutcome = await stack.approval.request({
    agent: workerAgent,
    toolName: 'bash',
    callId: 'c-routine',
    reason: 'Run npm test',
  })
  assert.equal(routineOutcome, 'allowed-once')
  assert.equal(cards.length, 0)
  assert.ok((apprRt.state.approvalReviews ?? []).some(r => r.reasonCode === 'chief-inherited-allow' && r.tool === 'bash'))

  // Hard red line (git push) via real ApprovalService still opens a localHumanOnly manual card.
  await runPreExec({ name: 'bash', callId: 'c-push', agent: workerAgent, arguments: { command: 'git push origin feat' } })
  const pushPromise = stack.approval.request({
    agent: workerAgent,
    toolName: 'bash',
    callId: 'c-push',
    reason: 'Push branch',
  })
  await new Promise(resolve => setImmediate(resolve))
  const pushCard = cards.find(c => c.tool === 'bash')
  assert.ok(pushCard, 'git push must open a manual approval card')
  assert.equal(apprRt.isLocalOnlyApproval(pushCard.id), true)
  assert.equal(pushCard.review?.reasonCode, 'red-line-external-publish')
  apprRt.answerApproval(pushCard.id, 'reject', { channel: 'local' })
  assert.equal(await pushPromise, 'rejected')
})

test('12. regression: read-only Bot in writable group and live downgrade lock sandbox to read-only, archived ancestor revokes inheritance, and workspaceDirs stays leaf-only', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-ro-anc-'))
  const chiefDir = join(root, 'chief-dir')
  const midDir = join(root, 'mid-dir')
  const leafDir = join(root, 'leaf-dir')
  mkdirSync(chiefDir, { recursive: true })
  mkdirSync(midDir, { recursive: true })
  mkdirSync(leafDir, { recursive: true })
  const coordDb = openCoordinationDb({ path: join(root, 'coord.sqlite') })
  t.after(() => {
    try { coordDb.close() } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  const bots = {
    chief: { id: 'chief', name: 'Chief', sessionId: 's-chief', permission: 'danger-full-access', workDir: chiefDir },
    roBot: { id: 'roBot', name: 'Reader', sessionId: 's-ro', permission: 'read-only' },
    midBot: { id: 'midBot', name: 'Mid', sessionId: 's-mid', permission: 'workspace-write', workDir: midDir },
    leafBot: { id: 'leafBot', name: 'Leaf', sessionId: 's-leaf', permission: 'workspace-write', workDir: leafDir },
  }
  const rooms = {
    wsRoom: { id: 'wsRoom', name: 'Dev Room', members: ['chief', 'roBot', 'leafBot'], permission: 'workspace-write', sessions: { roBot: 's-ro-room', leafBot: 's-leaf-room' } },
  }
  const { rt, modes, policies } = makeFakePermissionsRt({ mainBotIds: ['chief'], bots, rooms, coordDb })
  rt.groupOwners.set('s-ro-room', { roomId: 'wsRoom', botId: 'roBot' })
  rt.groupOwners.set('s-leaf-room', { roomId: 'wsRoom', botId: 'leafBot' })

  const roRoomAgent = await rt.resolveAgent('s-ro-room')
  const leafRoomAgent = await rt.resolveAgent('s-leaf-room')
  modes.set('s-ro-room', 'workspace-write')
  policies.set('s-ro-room', 'ask')
  modes.set('s-leaf-room', 'workspace-write')
  policies.set('s-leaf-room', 'ask')

  // Read-only Bot in workspace-write room gets read-only sandbox immediately.
  await rt.applyPermission(bots.roBot, 's-ro-room', rooms.wsRoom)
  assert.equal(modes.get('s-ro-room'), 'read-only')
  modes.set('s-ro-room', 'workspace-write')
  await rt.applyReviewPolicy(roRoomAgent)
  assert.equal(modes.get('s-ro-room'), 'read-only')

  // 2-hop delegation: leafBot workspaceDirs contains ONLY leafDir (never chiefDir or midDir).
  const fgChief = coordDb.ensureForegroundWork({ botId: 'chief', sessionId: 's-chief' }).work
  const workMid = coordDb.createWork({
    workId: 'w-mid', botId: 'midBot', kind: 'task', status: 'running',
    parentWorkId: fgChief.workId, originKind: 'bot', sessionId: 's-mid', workspaceDir: midDir,
  }).work
  coordDb.createCall({ callId: 'c-mid', parentWorkId: fgChief.workId, childWorkId: workMid.workId, callerBotId: 'chief', calleeBotId: 'midBot', returnAddress: 'fg:chief' })
  const workLeaf = coordDb.createWork({
    workId: 'w-leaf', botId: 'leafBot', kind: 'task', status: 'running',
    parentWorkId: workMid.workId, originKind: 'bot', sessionId: 's-leaf-room', workspaceDir: leafDir,
  }).work
  coordDb.createCall({ callId: 'c-leaf', parentWorkId: workMid.workId, childWorkId: workLeaf.workId, callerBotId: 'midBot', calleeBotId: 'leafBot', returnAddress: 'task:w-mid' })

  const effLeaf = resolveEffectivePermission(rt, { sessionId: 's-leaf-room', botId: 'leafBot', roomId: 'wsRoom' })
  assert.equal(effLeaf.inheritedFromChief, true)
  assert.ok(effLeaf.workspaceDirs.some(d => d.includes('leaf-dir')))
  assert.equal(effLeaf.workspaceDirs.some(d => d.includes('mid-dir')), false)
  assert.equal(effLeaf.workspaceDirs.some(d => d.includes('chief-dir')), false)

  // Live downgrade of room to read-only while delegated locks sandbox to read-only on next applyReviewPolicy.
  await rt.applyReviewPolicy(leafRoomAgent)
  assert.equal(modes.get('s-leaf-room'), 'workspace-write')
  rooms.wsRoom.permission = 'read-only'
  await rt.applyReviewPolicy(leafRoomAgent)
  assert.equal(modes.get('s-leaf-room'), 'read-only')
  rooms.wsRoom.permission = 'workspace-write'

  // Archiving the intermediate ancestor session revokes inheritance (fail-closed).
  rt.pastOwners.set('s-mid', { botId: 'midBot' })
  const effAfterMidArchive = resolveEffectivePermission(rt, { sessionId: 's-leaf-room', botId: 'leafBot', roomId: 'wsRoom' })
  assert.equal(effAfterMidArchive.inheritedFromChief, false)
  assert.equal(effAfterMidArchive.permission, 'workspace-write')
})

test('13. regression: DM scope review admits live skills, rejects absent skills, and rejects background task sessions', async () => {
  const bots = {
    chief: { id: 'chief', name: 'Chief', sessionId: 's-chief', permission: 'review', model: 'mock/chief' },
    worker: { id: 'worker', name: 'Worker', sessionId: 's-worker', permission: 'review' },
  }
  const { rt } = makeFakePermissionsRt({ mainBotIds: ['chief'], bots })
  rt.ctx.skills = { list: async () => [{ name: 'live-skill', invocation: { modelInvocable: true } }] }
  rt.taskOwners.set('s-task', { botId: 'worker', taskId: 't1' })
  rt.eventsBackwards = async function* () {
    yield { type: 'user/message', seq: 1, data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'Enable live-skill please' }] } }
  }
  rt.ctx.llm = {
    resolveModelInfo: async () => ({ defaultMaxTokens: 1024 }),
    stream: fakeStream(JSON.stringify({
      risk_level: 'low',
      user_authorization: { level: 'high', evidence: ['u1'] },
      outcome: 'allow',
      rationale: 'User requested live-skill.',
    })),
  }
  // Background task session is NOT eligible for DM scope review.
  assert.equal(isChiefDmScopeEligible(rt, {
    owner: { botId: 'worker', sessionId: 's-task', ownerSessionId: 's-task', taskId: 't1' },
    request: { toolName: 'propose_bot_config' },
    evidence: { kind: 'capability', dshAccessIds: ['dsh:skill:live-skill'] },
  }), false)
  // Foreground DM with live skill succeeds.
  const ok = await reviewChiefDmScope(rt, {
    request: { toolName: 'propose_bot_config', callId: 'c1' },
    owner: { botId: 'worker', sessionId: 's-worker', ownerSessionId: 's-worker' },
    evidence: { kind: 'capability', dshAccessIds: ['dsh:skill:live-skill'] },
    signal: new AbortController().signal,
  })
  assert.equal(ok.decision, 'allow')
  // Absent skill fails closed.
  await assert.rejects(
    reviewChiefDmScope(rt, {
      request: { toolName: 'propose_bot_config', callId: 'c2' },
      owner: { botId: 'worker', sessionId: 's-worker', ownerSessionId: 's-worker' },
      evidence: { kind: 'capability', dshAccessIds: ['dsh:skill:missing-skill'] },
      signal: new AbortController().signal,
    }),
    /outside Chief admission rules/i,
  )
})
