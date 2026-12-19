import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as installApprovals } from '../src/host/approvals.js'
import { install as installBotTasks } from '../src/host/bot-tasks.js'
import { VAULT_SHELL_TOOL } from '../src/host/constants.js'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { ESCALATION, install as installExtraFolders } from '../src/host/extra-folders.js'
import { install as installFolders } from '../src/host/folders.js'
import { install as installInbox } from '../src/host/inbox.js'
import { install as installStore } from '../src/host/store.js'
import { foregroundApprovalsOf } from '../src/client/approval-match.js'
import { roomApprovals } from '../src/client/member-model.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
const ticks = async (n = 6) => { for (let i = 0; i < n; i += 1) await tick() }

function makeHarness(t, { team, withBotTasks = false, extraRt = {}, services = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsb-4119-'))
  const home = join(root, 'bot')
  const dshHome = join(root, 'dsh')
  mkdirSync(home, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  const statePath = join(home, 'state.json')
  if (team !== undefined) {
    writeFileSync(statePath, JSON.stringify({
      version: 1,
      revision: 1,
      mainBotIds: [],
      bots: {},
      rooms: {},
      agents: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
      views: {},
      switching: {},
      prefs: {},
      ...team,
    }, null, 2))
  }

  const listeners = new Map()
  const disposers = []
  const warnings = []
  const runChain = (name, arg, terminal = async () => 'unavailable') => {
    const list = listeners.get(name) ?? []
    let index = 0
    const next = () => {
      const fn = list[index++]
      return fn ? fn(arg, next) : terminal()
    }
    return Promise.resolve().then(next)
  }

  const ctx = {
    logger: { warn: (...args) => warnings.push(args.join(' ')), info() {} },
    get: name => services[name],
    on(name, fn, opts) {
      const prev = listeners.get(name) ?? []
      listeners.set(name, opts?.prepend ? [fn, ...prev] : [...prev, fn])
      return () => {}
    },
    effect(fn) { disposers.push(fn()) },
  }

  const rt = {
    ctx,
    home,
    dshHome,
    statePath,
    config: {},
    teamTools: [],
    live: new Map(),
    warn: (...args) => warnings.push(args.join(' ')),
    autoRoomName: () => 'Group',
    retitleRoom: async () => {},
    callDetail: () => ({}),
    redactGroupVault: (_sid, value) => value,
    keepGroupLine: (_roomId, line) => line,
    sessionOfRoom: room => room?.sessionId ?? room?.id,
    resolveAgent: async () => undefined,
    ...extraRt,
  }

  installStore(rt)
  installCoordDb(rt)
  if (withBotTasks) installBotTasks(rt)
  installApprovals(rt)
  installInbox(rt)

  t.after(() => {
    for (const fn of disposers) {
      try { fn?.() } catch {}
    }
    const db = rt.existingCoordDb?.()
    db?.close?.()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  const ask = (request, next = async () => 'unavailable') => runChain('approval/request', request, next)
  const preExecute = exec => runChain('tools/pre-execute', exec, async () => ({ kind: 'allow' }))
  return { root, rt, ctx, listeners, warnings, ask, preExecute, runChain }
}

const agentOf = (id, header = {}) => ({ id, session: { id, header: { id, ...header } } })

test('claims delegate_work approvals from pastOwners segments and retired tasks across restart', async (t) => {
  const { rt, ask } = makeHarness(t, {
    withBotTasks: true,
    team: {
      mainBotIds: ['b1'],
      bots: {
        b1: {
          id: 'b1',
          sessionId: 'b1-current',
          name: 'Chief',
          role: 'Ops',
          instructions: '',
          createdAt: 1,
          segments: [{ sessionId: 'b1-old-seg', endedAt: 100 }],
          tasks: [
            { id: 'task-active', sessionId: 'b1-task-retired-on-boot', status: 'running', title: 'Nightly sync' },
            { id: 'task-done', sessionId: 'b1-task-settled', status: 'stopped', title: 'Earlier sync' },
          ],
        },
      },
    },
  })

  await rt.load()
  // Simulate a task session retired from live owners into pastOwners across restart
  // (bot-tasks.js retired reconcileTasksAfterRestart in 0.0.45).
  rt.chatOwners.delete('b1-task-retired-on-boot')
  rt.taskOwners.delete('b1-task-retired-on-boot')
  rt.pastOwners.set('b1-task-retired-on-boot', { botId: 'b1' })
  assert.equal(rt.pastOwners.get('b1-task-retired-on-boot')?.botId, 'b1')

  for (const sid of ['b1-old-seg', 'b1-task-retired-on-boot', 'b1-task-settled']) {
    let nextCalls = 0
    const pending = ask(
      { agent: agentOf(sid), toolName: 'delegate_work', callId: `call-${sid}`, reason: 'Delegate follow-up' },
      async () => { nextCalls += 1; return 'unavailable' },
    )
    await ticks()
    assert.equal(nextCalls, 0)
    const list = rt.approvalsView()
    assert.equal(list.length, 1)
    assert.equal(list[0].botId, 'b1')
    assert.equal(list[0].sessionId, sid)
    assert.equal('archived' in list[0], false)
    const expectedTaskId = sid === 'b1-task-retired-on-boot' ? 'task-active' : (sid === 'b1-task-settled' ? 'task-done' : undefined)
    assert.equal(list[0].taskId, expectedTaskId)
    const tail = foregroundApprovalsOf(list, 'b1', 'b1-current')
    assert.deepEqual(tail.map(entry => entry.id), expectedTaskId === undefined ? [list[0].id] : [])
    rt.answerApproval(list[0].id, 'allow')
    assert.equal(await pending, 'allowed-once')
  }
})

test('routes pastOwners group member segments to group approvals, redacts vault shell, and ignores prototype keys on switching', async (t) => {
  const { rt, ask } = makeHarness(t, {
    team: {
      bots: { b1: { id: 'b1', sessionId: 'b1-live', name: 'Chief', role: 'Ops', instructions: '', createdAt: 1 } },
      rooms: {
        r1: {
          id: 'r1',
          sessionId: 'r1-relay',
          name: 'Eng',
          members: ['b1'],
          sessions: { b1: 'g-b1-cur' },
          segments: { b1: [{ sessionId: 'g-b1-old', endedAt: 50 }] },
        },
      },
      switching: {
        'b1-live': { botId: 'b1', since: 10 },
        'g-sw': { botId: 'b1', roomId: 'r1', since: 20 },
      },
    },
  })
  await rt.load()

  let nextCalls = 0
  const oldPending = ask(
    { agent: agentOf('g-b1-old'), toolName: VAULT_SHELL_TOOL, callId: 'c-vault', reason: 'secret-token-leak' },
    async () => { nextCalls += 1; return 'unavailable' },
  )
  const swPending = ask(
    { agent: agentOf('g-sw'), toolName: 'delegate_work', callId: 'c-gsw', reason: 'Switch in flight' },
    async () => { nextCalls += 1; return 'unavailable' },
  )
  await ticks()
  assert.equal(nextCalls, 0)
  const list = rt.approvalsView()
  assert.equal(list.length, 2)
  assert.equal(list.find(e => e.sessionId === 'g-b1-old')?.reason, 'Run a vault command with approval.')
  assert.equal(list.find(e => e.sessionId === 'g-sw')?.roomId, 'r1')
  const grouped = roomApprovals({ id: 'r1', members: ['b1'] }, { approvals: list }, { asks: {} }, { byId: { b1: { id: 'b1', name: 'Chief' } } })
  assert.equal(grouped.length, 2)
  for (const entry of list) rt.answerApproval(entry.id, 'reject')
  assert.deepEqual(await Promise.all([oldPending, swPending]), ['rejected', 'rejected'])

  // Prototype keys on state.switching are ignored.
  let protoNext = 0
  assert.equal(
    await ask(
      { agent: agentOf('constructor'), toolName: 'bash', callId: 'c-proto', reason: 'Proto key' },
      async () => { protoNext += 1; return 'unavailable' },
    ),
    'unavailable',
  )
  assert.equal(protoNext, 1)
})

test('extra-folders refuses auto-approval for pastOwners group segments and revokes Always allow when context drifts', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-4119-ef-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const workDir = join(root, 'work')
  const botExtra = join(root, 'bot-extra')
  mkdirSync(workDir, { recursive: true })
  mkdirSync(botExtra, { recursive: true })
  const realExtra = realpathSync(botExtra)
  let sandboxMode = 'workspace-write'

  const services = {
    sandboxPolicy: { resolve: () => ({ mode: sandboxMode, workspaceRoot: workDir }) },
    fs: {
      resolve: async target => target,
      processPath: path => path,
      processPathFromHostPath: path => path,
    },
  }
  const h = makeHarness(t, {
    services,
    team: {
      bots: { b1: { id: 'b1', sessionId: 'b1-cur', name: 'Chief', role: 'Ops', instructions: '', createdAt: 1, extraDirs: [realExtra] } },
      rooms: {
        r1: {
          id: 'r1',
          sessionId: 'r1-relay',
          name: 'Eng',
          members: ['b1'],
          workDir,
          extraDirs: [],
          sessions: { b1: 'g-b1-cur' },
          segments: { b1: [{ sessionId: 'g-b1-old', endedAt: 50 }] },
        },
      },
    },
    extraRt: {
      sessionFolder: () => workDir,
      isFolder: async () => true,
      real: async p => realpathSync(p),
      guarded: async () => false,
      privateClash: async () => false,
      teamFolder: () => undefined,
      cleanWorkDir: async p => p,
      engineOfBot: () => 'model',
    },
  })
  h.ctx.systemPrompt = { section: () => () => {} }
  installFolders(h.rt)
  installExtraFolders(h.rt)
  await h.rt.load()

  // Historical group segment must NOT auto-approve writes into the Bot's own extraDirs.
  const oldAgent = agentOf('g-b1-old', { cwd: workDir })
  const exec = { name: 'write', callId: 'w-old', agent: oldAgent, arguments: { file_path: join(realExtra, 'a.txt'), sandbox_permissions: 'danger-full-access' } }
  const pendingOld = h.runChain('tools/execute', exec, () => h.ask(
    { agent: oldAgent, toolName: 'write', callId: 'w-old', reason: `${ESCALATION} need write` },
    async () => 'fallback-ask',
  ))
  await ticks()
  const open = h.rt.approvalsView()
  assert.equal(open.length, 1)
  assert.equal(open[0].alwaysAllow, undefined, 'archived segment must not offer Always allow')
  h.rt.answerApproval(open[0].id, 'reject')
  assert.equal(await pendingOld, 'rejected')

  // Live session with Always allow loses the grant if sandbox mode changes before click.
  const liveAgent = agentOf('b1-cur', { cwd: workDir })
  const liveTarget = join(root, 'new-dir')
  mkdirSync(liveTarget, { recursive: true })
  const liveExec = { name: 'write', callId: 'w-live', agent: liveAgent, arguments: { file_path: join(liveTarget, 'f.txt'), sandbox_permissions: 'danger-full-access' } }
  await h.preExecute(liveExec)
  const pendingLive = h.ask({ agent: liveAgent, toolName: 'write', callId: 'w-live', reason: `${ESCALATION} need write` })
  let liveCard
  for (let i = 0; i < 50; i += 1) {
    liveCard = h.rt.approvalsView()[0]
    if (liveCard?.alwaysAllow) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(liveCard?.alwaysAllow, 'live session should offer Always allow before drift')
  sandboxMode = 'read-only'
  assert.throws(
    () => h.rt.answerApproval(liveCard.id, 'always'),
    err => err?.code === 'bot/refused',
  )
  assert.equal(h.rt.approvalsView()[0]?.alwaysAllow, undefined, 'drifted context must clear Always allow offer')
  h.rt.answerApproval(liveCard.id, 'reject')
  assert.equal(await pendingLive, 'rejected')
})
