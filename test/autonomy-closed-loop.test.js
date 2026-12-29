import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { announcesWork, hasOptionalSuggestion, promisesNextStep } from '../src/host/claims.js'
import { openCoordinationDb, SCHEMA_VERSION } from '../src/host/coordination-db.js'
import { install as installTurns } from '../src/host/turns.js'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { createWorkerRuntime } from '../src/host/worker-runtime.js'
import { createWorkerStore } from '../src/host/worker-store.js'
import { privateWorkerTool, workerRoutes } from '../src/host/workers.js'
import { evaluateWorkerTool, installWorkerGuard, WORKER_SESSION_PREFIX } from '../src/host/worker-guard.js'
import { payloadOf, review, setupV2, user } from './approval-v2-helpers.js'

async function until(check, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > end) assert.fail('Timed out waiting for condition')
    await tick()
  }
}

function makeTempDir(t, prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// -----------------------------------------------------------------------------
// Part 2: claims / continuation detection & bounded non-resettable nudges
// -----------------------------------------------------------------------------

test('announcesWork, promisesNextStep, and hasOptionalSuggestion handle completion override, colons/commas, and optional text', () => {
  assert.equal(announcesWork('检查已完成，下一步跑测试。'), true)
  assert.equal(announcesWork('刚才还在检查配置。现在已经完成了。'), false)
  assert.equal(announcesWork('刚才还在检查配置。现在已经完成了。结果见附件。'), false)
  assert.equal(promisesNextStep('检查已完成，下一步跑测试。'), true)
  assert.equal(promisesNextStep('下一步：运行测试。'), true)
  assert.equal(promisesNextStep('文件改好了，接下来运行测试。'), true)
  assert.equal(promisesNextStep("Updated config; next I'll run the tests."), true)
  assert.equal(promisesNextStep("Next, I'll run tests."), true)
  assert.equal(promisesNextStep('已完成。如果需要我可以跑测试。'), false)
  assert.equal(promisesNextStep('已完成，你可以下一步跑测试。'), false)
  assert.equal(hasOptionalSuggestion("Done. If you want, I'll run the tests."), true)
})

function makeTurnsHarness({ coordDb, taskOwners = new Map() } = {}) {
  const handlers = new Map()
  const delivered = []
  const lifecycles = []
  const bot = { id: 'b1', name: 'Ada' }
  const rt = {
    ctx: {
      on(name, fn) {
        const list = handlers.get(name) ?? []
        list.push(fn)
        handlers.set(name, list)
        return () => {}
      },
      get: () => undefined,
      effect: () => () => {},
    },
    state: { bots: { b1: bot }, rooms: {}, questions: {}, views: {} },
    isBotSession: id => id === 's1',
    roomOf: () => undefined,
    selfOf: id => (id === 's1' ? 'b1' : undefined),
    botOf: id => rt.state.bots[id],
    chatOwners: new Map([['s1', 'b1']]),
    groupOwners: new Map(),
    taskOwners,
    externalOwners: new Map(),
    waitsForApproval: () => false,
    runningJobs: () => [],
    hasSubagents: () => false,
    coordDb,
    existingCoordDb: () => coordDb,
    userAnswered: () => {},
    userWrote: () => {},
    save: async () => {},
    warn: () => {},
    deliver: async (msg) => {
      delivered.push(msg)
      return `ex-${delivered.length}`
    },
    notifyTurnLifecycle: event => lifecycles.push(event),
  }
  installTurns(rt)
  const emit = (type, data, seq = 1) => {
    for (const fn of handlers.get('session/event') ?? []) {
      fn({ id: 's1', requestHeader: () => ({}) }, { type, seq, data, time: Date.now() })
    }
  }
  return { rt, bot, delivered, lifecycles, emit }
}

test('1:1 continuation enforces non-resettable 2-nudge cap, records TURN_PAUSED_INCOMPLETE, and ignores failed todo_write', async () => {
  const { bot, delivered, lifecycles, emit } = makeTurnsHarness()

  // Failed todo_write must not arm continuation.
  emit('turn/start', { turn: 1 })
  emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Do task' }] })
  emit('tool/call', { callId: 't-err', name: 'todo_write', arguments: JSON.stringify({ todos: [{ content: 'run tests', status: 'pending' }] }) })
  emit('tool/result', { callId: 't-err', isError: true, message: { toolCallId: 't-err', isError: true, content: [] } })
  emit('assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'All done.' }] } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await tick()
  assert.equal(delivered.length, 0)
  assert.equal(lifecycles.at(-1)?.continuationExhausted, undefined)

  // Successful todo_write with open item allows exactly 2 nudges across read/todo_write, then exhausts visibly.
  for (let turn = 2; turn <= 4; turn += 1) {
    emit('turn/start', { turn })
    emit('tool/call', { callId: `r-${turn}`, name: 'read', arguments: JSON.stringify({ file_path: 'a.js' }) })
    emit('tool/result', { callId: `r-${turn}`, isError: false, message: { toolCallId: `r-${turn}`, isError: false, content: [] } })
    emit('tool/call', { callId: `td-${turn}`, name: 'todo_write', arguments: JSON.stringify({ todos: [{ content: 'run tests', status: 'in_progress' }] }) })
    emit('tool/result', { callId: `td-${turn}`, isError: false, message: { toolCallId: `td-${turn}`, isError: false, content: [] } })
    emit('assistant/message', { turn, message: { content: [{ type: 'text', text: '检查已完成，下一步跑测试。' }] } })
    emit('turn/end', { turn, reason: { kind: 'completed' } })
    await tick()
  }
  assert.equal(delivered.length, 2, 'read/todo_write must not reset the 2-nudge budget')
  assert.equal(delivered[0].role, 'retry')
  assert.equal(delivered[1].role, 'retry')
  assert.equal(lifecycles.at(-1).continuationExhausted, true)
  assert.equal(lifecycles.at(-1).openTodosCount, 1)
  assert.equal(bot.failures?.s1?.code, 'TURN_PAUSED_INCOMPLETE')
})

test('continuation checks foreground waits, allows non-group taskOwners, isolates coord todos/revisions, skips optional suggestions, and prevents >512 eviction', async (t) => {
  const dir = makeTempDir(t, 'ds-bot-turns-coord-')
  const coordDb = openCoordinationDb({ home: dir })
  t.after(() => coordDb.close())
  const fg = coordDb.ensureForegroundWork({ botId: 'b1', sessionId: 's1' }).work
  const { work: w1 } = coordDb.createWork({ botId: 'b1', kind: 'task', logicalAddress: 'bot:b1:w1', title: 'W1' })
  const taskOwners = new Map([['s1', { botId: 'b1', taskId: 't1' }]])
  const { delivered, emit } = makeTurnsHarness({ coordDb, taskOwners })

  // Required foreground wait suppresses 1:1 continuation when info is undefined.
  coordDb.addWait({ waitId: 'wt-fg-1', workId: fg.workId, kind: 'call', targetId: 'call-fg-1', required: true })
  emit('turn/start', { turn: 1 })
  emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Delegate' }] })
  emit('assistant/message', { turn: 1, message: { content: [{ type: 'text', text: '下一步跑测试。' }] } })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await tick()
  assert.equal(delivered.length, 0)
  coordDb.resolveWait({ waitId: 'wt-fg-1', status: 'resolved' })

  // Non-group taskOwner with valid coordWorkId continues on unexecuted next step.
  emit('turn/start', { turn: 2 })
  emit('user/message', { source: { kind: 'bot', role: 'request', coordWorkId: w1.workId, coordRevision: w1.revision } })
  emit('tool/call', { callId: 'td-w1', name: 'todo_write', arguments: JSON.stringify({ todos: [{ content: 'verify', status: 'pending' }] }) })
  emit('tool/result', { callId: 'td-w1', isError: false, message: { toolCallId: 'td-w1', isError: false, content: [] } })
  emit('assistant/message', { turn: 2, message: { content: [{ type: 'text', text: 'Done step 1.' }] } })
  emit('turn/end', { turn: 2, reason: { kind: 'completed' } })
  await tick()
  assert.equal(delivered.length, 1)

  // Interleaved human message does not erase w1's todo_write state.
  emit('turn/start', { turn: 3 })
  emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Side question' }] })
  emit('assistant/message', { turn: 3, message: { content: [{ type: 'text', text: 'Answered.' }] } })
  emit('turn/end', { turn: 3, reason: { kind: 'completed' } })
  await tick()
  assert.equal(delivered.length, 1)

  emit('turn/start', { turn: 4 })
  emit('user/message', { source: { kind: 'bot', role: 'request', coordWorkId: w1.workId, coordRevision: w1.revision } })
  emit('assistant/message', { turn: 4, message: { content: [{ type: 'text', text: 'Still finishing.' }] } })
  emit('turn/end', { turn: 4, reason: { kind: 'completed' } })
  await tick()
  assert.equal(delivered.length, 2, 'w1 todo survived interleaved user message and hit cap')

  // Optional suggestion in zero-tool delegated turn must not trigger retry.
  const { work: wOpt } = coordDb.createWork({ botId: 'b1', kind: 'task', logicalAddress: 'bot:b1:wopt', title: 'Opt' })
  emit('turn/start', { turn: 5 })
  emit('user/message', { source: { kind: 'bot', role: 'request', coordWorkId: wOpt.workId, coordRevision: wOpt.revision } })
  emit('assistant/message', { turn: 5, message: { content: [{ type: 'text', text: "Done. If you want, I'll run the tests." }] } })
  emit('turn/end', { turn: 5, reason: { kind: 'completed' } })
  await tick()
  assert.equal(delivered.length, 2)

  // Frozen coordRevision prevents late old-revision event from burning new revision's budget.
  const { work: wRev } = coordDb.createWork({ botId: 'b1', kind: 'task', logicalAddress: 'bot:b1:wrev', title: 'Rev' })
  coordDb.receiveMessage({ workId: wRev.workId, kind: 'revise', bodyPreview: 'rev 1', wake: true })
  assert.equal(coordDb.getWork(wRev.workId).revision > wRev.revision, true)
  emit('turn/start', { turn: 6 })
  emit('user/message', { source: { kind: 'bot', role: 'request', coordWorkId: wRev.workId, coordRevision: wRev.revision } })
  emit('assistant/message', { turn: 6, message: { content: [{ type: 'text', text: '下一步跑测试。' }] } })
  emit('turn/end', { turn: 6, reason: { kind: 'completed' } })
  await tick()
  assert.equal(delivered.length, 3)

  // Fill >512 distinct active coord keys; w1 (already exhausted) must stay exhausted.
  for (let i = 0; i < 520; i += 1) {
    emit('turn/start', { turn: 10 + i })
    emit('user/message', { source: { kind: 'bot', role: 'request', coordWorkId: `synthetic-${i}`, coordRevision: 0 } })
    emit('assistant/message', { turn: 10 + i, message: { content: [{ type: 'text', text: '下一步跑测试。' }] } })
    emit('turn/end', { turn: 10 + i, reason: { kind: 'completed' } })
  }
  await tick()
  const beforeW1Retry = delivered.length
  emit('turn/start', { turn: 999 })
  emit('user/message', { source: { kind: 'bot', role: 'request', coordWorkId: w1.workId, coordRevision: w1.revision } })
  emit('assistant/message', { turn: 999, message: { content: [{ type: 'text', text: '下一步跑测试。' }] } })
  emit('turn/end', { turn: 999, reason: { kind: 'completed' } })
  await tick()
  assert.equal(delivered.length, beforeW1Retry, 'active exhausted budget must not be evicted at 512 keys')
})

test('coordination-db pendingRetry recovery persists waking retry input even for acknowledged foreground work', (t) => {
  const dir = makeTempDir(t, 'ds-bot-pending-retry-')
  const db = openCoordinationDb({ home: dir })
  t.after(() => db.close())

  // Foreground work whose initial message was already acked before crash-before-rotation.
  const fg = db.ensureForegroundWork({ botId: 'b1', sessionId: 's1' }).work
  db.receiveMessage({ workId: fg.workId, kind: 'request', bodyPreview: 'Run task', wake: true })
  const claimed = db.claimReady({ botId: 'b1', owner: 'host-1' })
  assert.equal(claimed.work.workId, fg.workId)
  db.beginDeliveryAttempt({ workId: fg.workId, claimToken: claimed.claimToken, idempotencyKey: 'dk-1', throughSeq: 1 })
  db.ackInbox(fg.workId, 1)

  const marked = db.setPendingRetry({
    workId: fg.workId,
    claimToken: claimed.claimToken,
    expectedDeliveryKey: 'dk-1',
    nextDeliveryKey: 'dk-2',
    note: 'unfinished work remains',
    text: 'Continue the unfinished task now.',
  })
  assert.equal(marked.updated, true)

  const recovered = db.reconcileDeliveryStatus({
    workId: fg.workId,
    deliveryStatus: { status: 'completed', consumed: true, assistantText: '检查已完成，下一步跑测试。' },
    autoSettle: true,
    expectedClaimToken: claimed.claimToken,
    expectedDeliveryKey: 'dk-1',
  })
  assert.equal(recovered.action, 'requeue')
  assert.equal(recovered.reason, 'retry_recovery')
  const unread = db.listInbox(fg.workId, { unreadOnly: true })
  assert.equal(unread.length, 1, 'foreground recovery must leave a waking retry message in inbox')
  assert.equal(unread[0].dshIdempotencyKey, 'dk-2')
  assert.equal(unread[0].bodyPreview, 'Continue the unfinished task now.')
  assert.equal(db.getWork(fg.workId).meta?.pendingRetry, undefined)

  // rotateDeliveryKey also clears pendingRetry atomically.
  const reclaimed = db.claimReady({ botId: 'b1', owner: 'host-2' })
  assert.equal(reclaimed.unreadMessages.length, 1)
  db.beginDeliveryAttempt({ workId: fg.workId, claimToken: reclaimed.claimToken, idempotencyKey: 'dk-3', throughSeq: unread[0].seq })
  db.setPendingRetry({ workId: fg.workId, claimToken: reclaimed.claimToken, expectedDeliveryKey: 'dk-3', nextDeliveryKey: 'dk-4' })
  const rotated = db.rotateDeliveryKey({ workId: fg.workId, claimToken: reclaimed.claimToken, expectedDeliveryKey: 'dk-3', nextDeliveryKey: 'dk-4' })
  assert.equal(rotated.rotated, true)
  assert.equal(db.getWork(fg.workId).meta?.pendingRetry, undefined)
})

// -----------------------------------------------------------------------------
// Part 3: new Bot default 'review', context secret scrubbing & shell folder gate
// -----------------------------------------------------------------------------

test('newly created Bots default explicitly to review when available and keep omitted explicit picks', async (t) => {
  const home = makeTempDir(t, 'ds-bot-roster-review-')
  let n = 0
  const ctx = fakeContext({
    services: {
      permissionPresets: {
        catalog: () => ({
          defaultPreset: 'workspace-write',
          options: [
            { value: 'read-only', name: 'Read only' },
            { value: 'workspace-write', name: 'Workspace' },
            { value: 'danger-full-access', name: 'Full access' },
          ],
        }),
        resolve: (name) => ({ sandbox: name, approval: name === 'danger-full-access' ? 'never' : 'ask' }),
        current: () => 'workspace-write',
        set: () => {},
      },
      approval: { setPolicy: () => {}, overrideOf: () => undefined },
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
    },
  })
  ctx.fiber = { uid: 1 }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, archiveSession: async () => {} },
    sessionController: {
      create: async () => ({ sessionId: `s-${++n}` }),
      resolveAgent: async sessionId => ({
        agent: {
          model: { current: () => undefined, select: () => {} },
          session: { id: sessionId, header: {}, append: () => {} },
          inbox: { nextStep: [], nextTurn: [] },
          followup: () => {},
          inject: () => {},
        },
      }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  t.after(async () => { await ctx.dispose() })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    bots: { legacy: { id: 'legacy', name: 'Legacy', sessionId: 'legacy', permission: 'danger-full-access', createdAt: 1 } },
    rooms: {},
    mainBotIds: [],
  }))
  const rt = createRuntime(ctx, { home, memory: false })
  await rt.load()
  const fresh = await rt.createBot({ name: 'Fresh' })
  assert.equal(fresh.permission, 'review')
  assert.equal(rt.botOf('legacy').permission, 'danger-full-access', 'existing Bot stays unchanged')
  assert.equal(rt.permissionCatalog().options.some(opt => opt.value === 'danger-full-access'), false)
  await assert.rejects(rt.createBot({ name: 'Bad', permission: 'danger-full-access' }), /not available for Bots/)
  const explicit = await rt.createBot({ name: 'Explicit', permission: 'read-only' })
  assert.equal(explicit.permission, 'read-only')
  const cleared = await rt.createBot({ name: 'Cleared', permission: null })
  assert.equal(cleared.permission, undefined)
})

test('approval review scrubs both vault and structural secrets without auth elevation', async (t) => {
  const vaultSecret = 'sk-ctx-secret-999'
  const redactSecrets = text => String(text).replaceAll(vaultSecret, '[redacted]')

  // Vault secret in prior chat history succeeds without stale-context and loses ID.
  const lowEnv = setupV2(t, {
    events: [user(`My old note had ${vaultSecret}. Run npm test.`, 7)],
    redactSecrets,
    script: [review({ risk: 'low', auth: 'unknown', outcome: 'allow' })],
  })
  assert.equal(await lowEnv.outcome(lowEnv.ask({ command: 'npm test' })), 'allowed-once')
  const sent = payloadOf(lowEnv.calls[0])
  assert.equal(JSON.stringify(sent).includes(vaultSecret), false)
  assert.equal(sent.context[0].id, undefined)

  // Structural credential not registered in vault also loses its ID and cannot elevate high-risk auth.
  const structEnv = setupV2(t, {
    events: [user('API_KEY=unregistered-secret-value-12345 deploy now', 9)],
    redactSecrets: text => text,
    script: [review({ risk: 'high', auth: 'high', evidence: ['u9'], outcome: 'allow' })],
  })
  const structRes = structEnv.ask({ command: 'npm run deploy' })
  const entry = await structEnv.waitManual()
  assert.equal(entry.review.reasonCode, 'authorization-insufficient')
  assert.equal(payloadOf(structEnv.calls[0]).context[0].id, undefined)
  structEnv.rt.answerApproval(entry.id, 'reject')
  assert.equal(await structRes, 'rejected')
})

test('approval review blocks cd bypass, clobber redirection >|, dangling symlink redirection, and out-of-bounds cwd', async (t) => {
  const env = setupV2(t, { events: [] })
  env.rt.botOf('b').workDir = env.project
  symlinkSync('/etc/dsb-dangling-target.txt', join(env.project, 'dangling-link'))

  for (const [callId, command] of [
    ['c-abs', 'echo hi > /etc/dsb-outside-target.txt'],
    ['c-cd', 'cd /etc && echo hi > relative.txt'],
    ['c-clobber', 'echo hi >| /etc/dsb-outside-target.txt'],
    ['c-amp', 'echo hi &> /etc/dsb-outside-target.txt'],
    ['c-dangle', 'echo hi > dangling-link'],
  ]) {
    const res = env.ask({ callId, command })
    const entry = await env.waitManual()
    assert.equal(env.calls.length, 0, `${command} must divert before calling the model`)
    assert.equal(entry.review.reasonCode, 'policy-manual', command)
    env.rt.answerApproval(entry.id, 'reject')
    assert.equal(await res, 'rejected')
  }

  // In-bounds and /tmp redirections still reach the review model.
  assert.equal(await env.outcome(env.ask({ callId: 'c-in', command: `echo hi > ${join(env.project, 'ok.txt')}` })), 'allowed-once')
  assert.equal(await env.outcome(env.ask({ callId: 'c-tmp', command: 'echo hi > /tmp/dsb-ok.txt' })), 'allowed-once')
  assert.equal(env.calls.length, 2)

  // Out-of-bounds working directory -> manual with 0 model calls.
  const outsideCwd = makeTempDir(t, 'ds-bot-outside-cwd-')
  const cwdEnv = setupV2(t, { events: [], sessionDirs: { b: outsideCwd } })
  cwdEnv.rt.botOf('b').workDir = cwdEnv.project
  const cwdRes = cwdEnv.ask({ callId: 'c-cwd', command: 'npm test' })
  const cwdEntry = await cwdEnv.waitManual()
  assert.equal(cwdEnv.calls.length, 0)
  assert.equal(cwdEntry.review.reasonCode, 'policy-manual')
  cwdEnv.rt.answerApproval(cwdEntry.id, 'reject')
  assert.equal(await cwdRes, 'rejected')
})

// -----------------------------------------------------------------------------
// Part 4: cross-Bot routing block, wait atomicity, replay, granular cancel, retry & pure 7-tool guard
// -----------------------------------------------------------------------------

test('coordination-db upgrades legacy waits table CHECK constraint to allow worker without bumping SCHEMA_VERSION', (t) => {
  const dir = makeTempDir(t, 'ds-bot-waits-migrate-')
  const dbPath = join(dir, 'coordination.sqlite')
  openCoordinationDb({ path: dbPath }).close()

  const raw = new DatabaseSync(dbPath)
  raw.exec(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE waits_old (
      wait_id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL REFERENCES works(work_id),
      kind TEXT NOT NULL CHECK (kind IN ('call', 'ask', 'approval', 'user_question', 'secret')),
      target_id TEXT NOT NULL,
      target_work_id TEXT REFERENCES works(work_id),
      required INTEGER NOT NULL DEFAULT 1 CHECK (required IN (0, 1)),
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'cancelled')),
      resolution_json TEXT,
      meta_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      resolved_at INTEGER
    );
    DROP TABLE waits;
    ALTER TABLE waits_old RENAME TO waits;
    PRAGMA user_version = ${SCHEMA_VERSION};
  `)
  raw.close()

  const upgraded = openCoordinationDb({ path: dbPath })
  t.after(() => upgraded.close())
  assert.equal(upgraded.schemaVersion(), SCHEMA_VERSION)
  const { work } = upgraded.createWork({ botId: 'b1', kind: 'task', logicalAddress: 'bot:b1:w1', title: 'Parent' })
  const added = upgraded.addWait({ waitId: 'wt_wk_1', workId: work.workId, kind: 'worker', targetId: 'worker-run:r1', required: true })
  assert.equal(added.wait.kind, 'worker')
  const resolved = upgraded.resolveWait({
    waitId: 'wt_wk_1',
    status: 'resolved',
    resolution: { status: 'completed' },
    inboxMessage: { kind: 'result', dedupKey: 'worker-result:r1', senderBotId: 'b1', bodyPreview: 'done' },
  })
  assert.equal(resolved.resolved, true)
  assert.equal(upgraded.listInbox(work.workId).length, 1)
})

test('private_worker tool and local route strip injected originWorkId and block cross-Bot routing', async (t) => {
  const home = makeTempDir(t, 'ds-bot-worker-route-')
  const coordDb = openCoordinationDb({ home })
  t.after(() => coordDb.close())
  const fgA = coordDb.ensureForegroundWork({ botId: 'a', sessionId: 'home-a' }).work
  const { work: foreignB } = coordDb.createWork({ botId: 'b', kind: 'task', logicalAddress: 'bot:b:priv', title: 'B private' })
  const state = { bots: { a: { id: 'a', sessionId: 'home-a' }, b: { id: 'b', sessionId: 'home-b' } } }
  const rt = {
    home,
    state,
    coordDb,
    existingCoordDb: () => coordDb,
    load: async () => {},
    teamWriteLease: () => 1,
    assertTeamWriteLease: l => assert.equal(l, 1),
    botOf: id => state.bots[id],
    chatOf: id => state.bots[id]?.sessionId,
    selfOf: sid => (sid === 'home-a' ? 'a' : sid === 'home-b' ? 'b' : undefined),
    isBotSession: sid => sid === 'home-a' || sid === 'home-b',
    resolveWorkForSession: () => fgA,
    deliver: async msg => msg.exchangeId,
    warn: () => {},
  }
  const runtime = createWorkerRuntime(rt, {
    createStore: createWorkerStore,
    resolveDirectory: () => home,
    validateDirectory: () => true,
    execute: async () => 'secret-from-a',
  })
  t.after(() => runtime.dispose())

  // Tool injection attempt must not bind to foreignB.
  const tool = privateWorkerTool(rt, runtime)
  await tool.execute(
    { action: 'create', title: 'Steal', prompt: 'run', originWorkId: foreignB.workId },
    { agent: { id: 'home-a', session: { id: 'home-a' } } },
  )
  // Desktop route injection attempt must not bind to foreignB either.
  const routes = workerRoutes(runtime)
  await routes.workerCommand.handler({
    remote: false,
    meta: { localDesktop: true },
    body: { botId: 'a', action: 'create', title: 'RouteSteal', prompt: 'run', originWorkId: foreignB.workId },
  })
  await until(() => runtime.snapshot('a').runs.filter(r => r.status === 'completed').length === 2)
  assert.equal(coordDb.listWaits({ workId: foreignB.workId, status: 'open' }).length, 0)
  assert.equal(coordDb.listInbox(foreignB.workId).length, 0)

  // Direct internal cross-Bot call is also rejected.
  await assert.rejects(
    runtime.command('a', { action: 'create', title: 'Bad', prompt: 'run' }, { originWorkId: foreignB.workId }),
    /does not belong to this Bot/,
  )
})

test('worker-runtime fails closed on addWait error, enforces replay/resume origin safety, cancels only target workId, retries deferred Home, and reconciles >200 orphans + delete', async (t) => {
  const home = makeTempDir(t, 'ds-bot-worker-hard-')
  const coordDb = openCoordinationDb({ home })
  t.after(() => coordDb.close())
  const { work: w1 } = coordDb.createWork({ botId: 'a', kind: 'task', logicalAddress: 'bot:a:w1', title: 'W1' })
  const { work: w2 } = coordDb.createWork({ botId: 'a', kind: 'task', logicalAddress: 'bot:a:w2', title: 'W2' })
  const state = { bots: { a: { id: 'a', sessionId: 'home-a' } } }
  let switching = true
  const delivered = []
  let failAddWait = false
  const origAddWait = coordDb.addWait.bind(coordDb)
  const wrappedCoordDb = {
    ...coordDb,
    addWait: (...args) => {
      if (failAddWait) throw new Error('simulated sqlite busy')
      return origAddWait(...args)
    },
    getWork: (...args) => coordDb.getWork(...args),
    resolveWait: (...args) => coordDb.resolveWait(...args),
    receiveMessage: (...args) => coordDb.receiveMessage(...args),
    listWaits: (...args) => coordDb.listWaits(...args),
    isClosed: () => coordDb.isClosed(),
  }
  const rt = {
    home,
    state,
    coordDb: wrappedCoordDb,
    existingCoordDb: () => wrappedCoordDb,
    teamWriteLease: () => 1,
    assertTeamWriteLease: l => assert.equal(l, 1),
    botOf: id => state.bots[id],
    chatOf: id => state.bots[id]?.sessionId,
    selfOf: sid => (sid === 'home-a' ? 'a' : undefined),
    isSwitchingPart: () => switching,
    kickScheduler: async () => {},
    deliver: async msg => { delivered.push(msg); return msg.exchangeId },
    warn: () => {},
  }
  let releaseSlow
  const runtime = createWorkerRuntime(rt, {
    createStore: createWorkerStore,
    resolveDirectory: () => home,
    validateDirectory: () => true,
    execute: async (_host, { run, signal }) => {
      if (run.prompt === 'block-me') {
        await new Promise((resolve) => {
          releaseSlow = resolve
          signal.addEventListener('abort', resolve, { once: true })
        })
      }
      return `ok:${run.prompt}`
    },
  })
  t.after(() => runtime.dispose())

  // P1-06: addWait failure cancels run instead of starting unweighted.
  failAddWait = true
  await assert.rejects(
    runtime.command('a', { action: 'create', title: 'FailWait', prompt: 'never-run' }, { originWorkId: w1.workId }),
    /simulated sqlite busy/,
  )
  failAddWait = false
  await tick()
  assert.equal(runtime.snapshot('a').runs.at(-1).status, 'cancelled')

  // P1-09: unbound Home result completes while switching, then delivers once switching clears with NO new command.
  const unbound = await runtime.command('a', { action: 'create', title: 'Unbound', prompt: 'home-msg' })
  await until(() => runtime.snapshot('a').runs.find(r => r.id === unbound.run.id)?.status === 'completed')
  assert.equal(delivered.length, 0)
  switching = false
  await until(() => delivered.length === 1, 2500)
  assert.match(delivered[0].text, /home-msg/)

  // P1-07: paused Home run cannot be resumed under delegated work; cross-origin requestId replay conflicts.
  const paused = await runtime.command('a', { action: 'create', title: 'Paused', prompt: 'block-me' })
  await until(() => Boolean(releaseSlow))
  await runtime.command('a', { action: 'pause', workerId: paused.worker.id })
  const homeQueued = await runtime.command('a', { action: 'send', workerId: paused.worker.id, prompt: 'from-home', requestId: 'req-shared' })
  await assert.rejects(
    runtime.command('a', { action: 'send', workerId: paused.worker.id, prompt: 'from-home', requestId: 'req-shared' }, { originWorkId: w1.workId }),
    /different payload/,
  )
  await assert.rejects(
    runtime.command('a', { action: 'resume', workerId: paused.worker.id }, { originWorkId: w1.workId }),
    /queued runs from Home or another delegated work/,
  )
  assert.equal(homeQueued.run.status, 'queued')

  // P1-08: cancelForWork(a, w1) leaves w2's queued run alive on the same Worker.
  const rW1 = await runtime.command('a', { action: 'send', workerId: paused.worker.id, prompt: 'for-w1' }, { originWorkId: w1.workId })
  const rW2 = await runtime.command('a', { action: 'send', workerId: paused.worker.id, prompt: 'for-w2' }, { originWorkId: w2.workId })
  await runtime.cancelForWork('a', w1.workId)
  assert.equal(runtime.snapshot('a').runs.find(r => r.id === rW1.run.id).status, 'cancelled')
  assert.equal(runtime.snapshot('a').runs.find(r => r.id === rW2.run.id).status, 'queued')

  // P2-14: delete closes open waits for deleted Worker runs, and recover() clears >200 orphan waits.
  const pausedDel = await runtime.command('a', { action: 'create', title: 'ToDelete', prompt: 'del-run' }, { originWorkId: w2.workId })
  await runtime.command('a', { action: 'stop', workerId: pausedDel.worker.id })
  await until(() => coordDb.listWaits({ workId: w2.workId, kind: 'worker', status: 'open' }).length === 1)
  const w2Queued = await runtime.command('a', { action: 'create', title: 'DelQueued', prompt: 'never' }, { originWorkId: w2.workId })
  await runtime.command('a', { action: 'pause', workerId: w2Queued.worker.id })
  await runtime.command('a', { action: 'delete', workerId: w2Queued.worker.id })
  assert.equal(coordDb.getWait(`wt_wk_${w2Queued.run.id}`).status, 'cancelled')

  for (let i = 0; i < 205; i += 1) {
    coordDb.addWait({ waitId: `wt_wk_orphan_${i}`, workId: w1.workId, kind: 'worker', targetId: `worker-run:missing-${i}`, required: true })
  }
  runtime.recover()
  const stillOpen = coordDb.listWaits({ kind: 'worker', status: 'open', limit: Infinity }).filter(w => w.waitId.startsWith('wt_wk_orphan_'))
  assert.equal(stillOpen.length, 0)
  releaseSlow()
})

test('Option A keeps Workers strictly on the 7 file/search tools and denies worker_verify/bash/shell', (t) => {
  const root = makeTempDir(t, 'ds-bot-wguard-a-')
  const botDir = join(root, 'repo')
  mkdirSync(botDir, { recursive: true })
  const bot = { id: 'b1', sessionId: 'owner-1', name: 'A', workDir: botDir, extraDirs: [] }
  const sid = WORKER_SESSION_PREFIX + 'pure1'
  const workers = new Map([[sid, { id: 'w1', botId: bot.id, cwd: botDir, mode: 'write', sessionId: sid }]])
  const rt = {
    dshHome: join(root, 'dsh'),
    home: join(root, 'home'),
    teamFolder: root,
    ctx: { get: () => undefined, tools: { guard: () => () => {} }, on: () => () => {} },
    botOf: id => (id === bot.id ? bot : undefined),
    chatOf: id => (id === bot.id ? bot.sessionId : undefined),
    selfOf: s => (s === bot.sessionId ? bot.id : undefined),
    botToolAllowed: () => true,
    botAccessPolicy: { evaluateTool: () => ({ allow: true }) },
    extraDirsOf: () => [],
    workerOf: s => workers.get(s),
  }
  installWorkerGuard(rt)
  for (const name of ['worker_verify', 'bash', 'pwsh', 'shell', 'run_code']) {
    const denial = evaluateWorkerTool(rt, { name, arguments: { command: 'echo hi' }, agent: { id: sid, session: { id: sid } } })
    assert.match(denial.reason, /not available to Workers/, `${name} must stay denied`)
  }
})
