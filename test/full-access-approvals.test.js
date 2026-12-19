import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import PermissionPresetService from '@deepseek-ai/dsh-permission-presets'
import SandboxPolicy, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { buildSessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import ApprovalService, { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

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

function makeRuntime(t, { team, services = {} }) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-full-access-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext({ services })
  const rt = createRuntime(ctx, { home, diagnosticsFile: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return { home, ctx, rt }
}

test('Full access allowlist auto-allows opt-in actions while routing mandatory gates to localHumanOnly cards', async (t) => {
  const stack = await createRealPermissionStack(t)
  const fullSession = await stack.makeSession('b-full', 'danger-full-access')
  const wsSession = await stack.makeSession('b-ws', 'workspace-write')
  const idleSession = await stack.makeSession('b-idle', 'danger-full-access', undefined, { openTurn: false })
  const askSession = await stack.makeSession('b-ask', 'danger-full-access')
  setApprovalPolicy(askSession, 'ask')

  const agentsMap = new Map([
    ['b-full', { id: 'b-full', session: fullSession }],
    ['b-ws', { id: 'b-ws', session: wsSession }],
    ['b-idle', { id: 'b-idle', session: idleSession }],
    ['b-ask', { id: 'b-ask', session: askSession }],
  ])
  const { rt, ctx } = makeRuntime(t, {
    team: {
      version: 1,
      mainBotIds: ['b-full'],
      revision: 1,
      bots: {
        'b-full': { id: 'b-full', sessionId: 'b-full', name: 'Full', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 1 },
        'b-ws': { id: 'b-ws', sessionId: 'b-ws', name: 'WS', role: 'Dev', permission: 'workspace-write', instructions: '', createdAt: 2 },
        'b-idle': { id: 'b-idle', sessionId: 'b-idle', name: 'Idle', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 3 },
        'b-ask': { id: 'b-ask', sessionId: 'b-ask', name: 'Ask', role: 'Ops', permission: 'danger-full-access', instructions: '', createdAt: 4 },
      },
      rooms: {},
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

  assert.equal(rt.isFullAccessSession(agentsMap.get('b-full')), true)
  assert.equal(rt.isFullAccessSession(agentsMap.get('b-ws')), false)
  assert.equal(rt.isFullAccessSession(agentsMap.get('b-idle')), false)
  assert.equal(rt.isFullAccessSession(agentsMap.get('b-ask')), false)

  // Opt-in single-session local execution auto-allows under Full access.
  assert.equal(
    await rt.requestActionApproval(
      { agent: agentsMap.get('b-full'), toolName: 'write', reason: 'outside own folder' },
      { kind: 'tool', tool: 'write' },
      { allowFullAccess: true },
    ),
    'allowed-once',
  )

  // Mandatory gate (schedule_script) bypasses DSH auto-deny and opens a direct local card
  // that emits pause/resume and rejects non-local channels.
  const waitEvents = []
  ctx.on('ds-bot/local-approval-wait', evt => waitEvents.push(evt.action))
  let opened
  const off = rt.onApproval((kind, entry) => {
    if (kind === 'open') {
      opened = entry
      queueMicrotask(() => {
        assert.equal(rt.isLocalOnlyApproval(entry.id), true)
        assert.throws(
          () => rt.answerApproval(entry.id, 'allow', { channel: 'im' }),
          err => err?.code === 'bot/refused',
        )
        rt.answerApproval(entry.id, 'allow', { channel: 'local' })
      })
    }
  })
  t.after(off)
  const outcome = await rt.requestActionApproval(
    { agent: agentsMap.get('b-full'), toolName: 'schedule_script', reason: 'Create script?' },
    { kind: 'script-schedule', arguments: { title: 'Watch', script: 'return true;' } },
    { allowFullAccess: true },
  )
  off()
  assert.equal(outcome, 'allowed-once')
  assert.equal(opened?.tool, 'schedule_script')
  assert.deepEqual(waitEvents, ['pause', 'resume'])

  // Privacy approval cannot be bypassed even with allowFullAccess: true.
  let privacyOpened
  const off2 = rt.onApproval((kind, entry) => {
    if (kind === 'open') {
      privacyOpened = entry
      queueMicrotask(() => rt.answerApproval(entry.id, 'reject'))
    }
  })
  t.after(off2)
  assert.equal(
    await rt.requestActionApproval(
      { agent: agentsMap.get('b-full'), toolName: 'message_bot', privacy: true, reason: 'Share secret?' },
      { kind: 'privacy', arguments: {} },
      { allowFullAccess: true },
    ),
    'rejected',
  )
  off2()
  assert.equal(privacyOpened?.tool, 'message_bot')
})

test('approveFolder uses rt.isFullAccessSession without permissionPresets and fails closed when scheduled check or idle', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-folder-full-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const teamDir = join(root, 'team')
  const outsideDir = join(root, 'outside')
  mkdirSync(teamDir, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })

  const askStack = await createRealPermissionStack(t, { approvalPolicy: 'ask' })
  const callerAsk = await askStack.makeSession('m1', 'workspace-write')
  setSandboxMode(callerAsk, 'danger-full-access')
  const targetWs = await askStack.makeSession('w1', 'workspace-write')
  const agentsAsk = new Map([
    ['m1', { id: 'm1', session: callerAsk }],
    ['w1', { id: 'w1', session: targetWs }],
  ])
  let askHits = 0
  askStack.dsh.on('approval/request', () => { askHits += 1; return 'rejected' })
  const askEnv = makeRuntime(t, {
    team: {
      version: 1,
      mainBotIds: ['m1'],
      revision: 1,
      teamDir,
      bots: {
        m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Ops', instructions: '', createdAt: 1 },
        w1: { id: 'w1', sessionId: 'w1', name: 'Writer', role: 'Write', instructions: '', createdAt: 2 },
      },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    },
    services: { sandboxPolicy: askStack.sandboxPolicy, approval: askStack.approval, agents: askStack.agentsOf(agentsAsk) },
  })
  askEnv.rt.resolveAgent = async id => agentsAsk.get(id)
  await askEnv.rt.load()

  await assert.rejects(
    askEnv.rt.approveFolder(
      { name: 'update_bot', callId: 'f1', agent: agentsAsk.get('m1'), arguments: { bot: 'Writer', work_dir: outsideDir } },
      { path: outsideDir, who: { en: 'Writer', zh: 'Writer' }, botId: 'w1' },
    ),
    /was not allowed/,
  )
  assert.equal(askHits, 1)

  const neverStack = await createRealPermissionStack(t, { approvalPolicy: 'never' })
  const callerIdle = await neverStack.makeSession('m-idle', 'danger-full-access', undefined, { openTurn: false })
  const callerActive = await neverStack.makeSession('m-active', 'danger-full-access', undefined, { openTurn: true })
  const targetBounded = await neverStack.makeSession('w-bounded', 'workspace-write')
  const agentsNever = new Map([
    ['m-idle', { id: 'm-idle', session: callerIdle }],
    ['m-active', { id: 'm-active', session: callerActive }],
    ['w-bounded', { id: 'w-bounded', session: targetBounded }],
  ])
  const neverEnv = makeRuntime(t, {
    team: {
      version: 1,
      mainBotIds: ['m-idle', 'm-active'],
      revision: 1,
      teamDir,
      bots: {
        'm-idle': { id: 'm-idle', sessionId: 'm-idle', name: 'Idle', role: 'Ops', instructions: '', createdAt: 1 },
        'm-active': { id: 'm-active', sessionId: 'm-active', name: 'Active', role: 'Ops', instructions: '', createdAt: 2 },
        'w-bounded': { id: 'w-bounded', sessionId: 'w-bounded', name: 'Writer', role: 'Write', instructions: '', createdAt: 3 },
      },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    },
    services: { sandboxPolicy: neverStack.sandboxPolicy, approval: neverStack.approval, agents: neverStack.agentsOf(agentsNever) },
  })
  neverEnv.rt.resolveAgent = async id => agentsNever.get(id)
  await neverEnv.rt.load()

  await assert.rejects(
    neverEnv.rt.approveFolder(
      { name: 'update_bot', callId: 'f2', agent: agentsNever.get('m-idle'), arguments: { bot: 'Writer', work_dir: outsideDir } },
      { path: outsideDir, who: { en: 'Writer', zh: 'Writer' }, botId: 'w-bounded' },
    ),
    /outside an open turn/,
  )

  const origInCheck = neverEnv.rt.inScheduledCheck
  neverEnv.rt.inScheduledCheck = () => true
  try {
    await assert.rejects(
      neverEnv.rt.approveFolder(
        { name: 'update_bot', callId: 'f2b', agent: agentsNever.get('m-active'), arguments: { bot: 'Writer', work_dir: outsideDir } },
        { path: outsideDir, who: { en: 'Writer', zh: 'Writer' }, botId: 'w-bounded' },
      ),
      /was not allowed/,
    )
  } finally {
    neverEnv.rt.inScheduledCheck = origInCheck
  }

  await neverEnv.rt.approveFolder(
    { name: 'update_bot', callId: 'f3', agent: agentsNever.get('m-active'), arguments: { bot: 'Writer', work_dir: outsideDir } },
    { path: outsideDir, who: { en: 'Writer', zh: 'Writer' }, botId: 'w-bounded' },
  )
})
