import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createRuntime } from '../index.js'
import { install as ensureContextRuntime } from '../src/host/context-runtime.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: {
      id: 'm1',
      sessionId: 'm1',
      name: 'Chief',
      role: 'Chief of Staff',
      model: 'deepseek/v4',
      instructions: '',
      createdAt: 1,
    },
  },
  rooms: {},
  exchanges: [],
  questions: {},
}

function textOf(message) {
  return (message?.content ?? []).map(block => block?.text ?? '').join('')
}

async function runPreStep(ctx, eventArgs, initialMessages = []) {
  const listeners = ctx.listeners.get('agent/pre-step') ?? []
  const runAt = (i) => {
    if (i >= listeners.length) return Promise.resolve({ kind: 'enter', messages: initialMessages })
    return listeners[i](eventArgs, () => runAt(i + 1))
  }
  return runAt(0)
}

async function emitDisposed(ctx, agent) {
  for (const fn of ctx.listeners.get('agent/disposed') ?? []) {
    await fn({ agent })
  }
}

async function setupBridge(t, { team = TEAM, events } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bots-empty-resident-'))
  const home = join(root, 'home')
  mkdirSync(home)
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

  const ctx = fakeContext()
  ctx.systemPrompt = {
    ...(ctx.systemPrompt ?? {}),
    section() { return () => {} },
    register() { return () => {} },
  }
  ctx.llm = {
    listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
    listModels: async () => [{ id: 'v4' }],
    resolveCallConfig: async selection => selection,
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }] } }),
    async* stream() {
      yield { type: 'text-delta', index: 0, text: '{"selected_memories":[]}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  ctx.sessionController = {
    events: events ?? (async () => ({ records: [], hasMore: false })),
  }
  const rt = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose() })
  await rt.load?.()
  await rt.externalMemoryEngineActive?.ready?.()
  Object.assign(rt.botModelServices.llm, ctx.llm)

  const handle = rt.externalMemoryBridge.handle
  const calls = { prepareTurn: 0, invalidateSession: 0 }
  const origPrepareTurn = handle.prepareTurn.bind(handle)
  const origInvalidateSession = handle.invalidateSession.bind(handle)
  handle.prepareTurn = async (...args) => {
    calls.prepareTurn += 1
    return origPrepareTurn(...args)
  }
  handle.invalidateSession = (...args) => {
    calls.invalidateSession += 1
    return origInvalidateSession(...args)
  }

  const writeMemory = (args, sessionId = 'm1') => {
    const def = rt.teamTools.find(d => d.name === 'memory_write')
    return def.execute(args, { agent: { id: sessionId, session: { id: sessionId } } })
  }

  return { ctx, rt, handle, calls, writeMemory }
}

test('empty MEMORY.md skips repeated invalidateSession and prepareTurn across multi-step turn, transitions cleanly when memory is added, re-emits on replay drop, and cleans up on agent/disposed', async (t) => {
  const { ctx, calls, writeMemory } = await setupBridge(t)

  const userMsg1 = createUserMessage({
    id: 'msg-1',
    content: [{ type: 'text', text: 'Check empty memory behavior' }],
    source: { kind: 'user' },
  })
  const agent1 = { id: 'm1', session: { id: 'm1', deriveMessages: () => [] } }

  // Turn 1 step 1: empty MEMORY.md -> runs prepareTurn once, emits no resident snapshot, does NOT invalidateSession.
  const t1s1 = await runPreStep(ctx, { agent: agent1, turn: 1, step: 1, signal: AbortSignal.timeout(5_000) }, [userMsg1])
  assert.equal(t1s1.messages.some(m => m.source?.kind === 'ds-bot-own-memory'), false)
  assert.equal(calls.prepareTurn, 1)
  assert.equal(calls.invalidateSession, 0)

  // Turn 1 step 2 & 3 (still empty MEMORY.md, same epoch): short-circuit cleanly.
  await runPreStep(ctx, { agent: agent1, turn: 1, step: 2, signal: AbortSignal.timeout(5_000) }, [userMsg1])
  await runPreStep(ctx, { agent: agent1, turn: 1, step: 3, signal: AbortSignal.timeout(5_000) }, [userMsg1])
  assert.equal(calls.prepareTurn, 1, 'empty resident index must not re-run prepareTurn on step >= 2')
  assert.equal(calls.invalidateSession, 0, 'empty resident index must not invalidateSession on step >= 2')

  // Write a real memory so Turn 2 step 1 injects a non-empty resident snapshot and flips emittedNonEmpty = true.
  await writeMemory({
    file: 'project_alpha.md',
    name: 'Alpha Project',
    type: 'project',
    description: 'Alpha release runs on Friday',
    content: 'Alpha release runs on Friday.',
  })
  const userMsg2 = createUserMessage({
    id: 'msg-2',
    content: [{ type: 'text', text: 'What is the alpha schedule?' }],
    source: { kind: 'user' },
  })
  const t2s1 = await runPreStep(ctx, { agent: agent1, turn: 2, step: 1, signal: AbortSignal.timeout(5_000) }, [userMsg2])
  const residentSnap = t2s1.messages.find(m => m.source?.kind === 'ds-bot-own-memory')
  assert.ok(residentSnap, 'Turn 2 step 1 must emit non-empty resident snapshot')
  assert.match(textOf(residentSnap), /project_alpha\.md/)
  assert.equal(calls.prepareTurn, 2)
  assert.equal(calls.invalidateSession, 0)

  // Turn 2 step 2 with resident snapshot present: short-circuit without prepareTurn or invalidateSession.
  const agentWithResident = { id: 'm1', session: { id: 'm1', deriveMessages: () => [residentSnap] } }
  await runPreStep(ctx, { agent: agentWithResident, turn: 2, step: 2, signal: AbortSignal.timeout(5_000) }, [userMsg2])
  assert.equal(calls.prepareTurn, 2)
  assert.equal(calls.invalidateSession, 0)

  // Turn 3 step 1 with resident snapshot present: prepareTurn returns residentIndex='' (already injected),
  // must preserve emittedNonEmpty=true rather than flipping to checkedEmpty=true.
  const userMsg3 = createUserMessage({
    id: 'msg-3',
    content: [{ type: 'text', text: 'Follow up question' }],
    source: { kind: 'user' },
  })
  const t3s1 = await runPreStep(ctx, { agent: agentWithResident, turn: 3, step: 1, signal: AbortSignal.timeout(5_000) }, [userMsg3])
  assert.equal(t3s1.messages.some(m => m.source?.kind === 'ds-bot-own-memory'), false)
  assert.equal(calls.prepareTurn, 3)
  assert.equal(calls.invalidateSession, 0)

  // Simulate host/CLI replay dropping the previously emitted resident snapshot in the same epoch.
  const t3s2Dropped = await runPreStep(ctx, { agent: agent1, turn: 3, step: 2, signal: AbortSignal.timeout(5_000) }, [userMsg3])
  const reEmitted = t3s2Dropped.messages.find(m => m.source?.kind === 'ds-bot-own-memory')
  assert.ok(reEmitted, 'dropped non-empty resident snapshot must be re-emitted')
  assert.match(textOf(reEmitted), /project_alpha\.md/)
  assert.equal(calls.invalidateSession, 1, 'must invalidateSession when previously emitted snapshot is dropped')
  assert.equal(calls.prepareTurn, 4)

  // Dispose cleans up both bridge resident tracking and engine session state so a recreated
  // agent with the same sessionId and epoch re-injects MEMORY.md cleanly without false invalidation.
  await emitDisposed(ctx, agent1)
  const userMsg4 = createUserMessage({
    id: 'msg-4',
    content: [{ type: 'text', text: 'After dispose' }],
    source: { kind: 'user' },
  })
  const t4s1 = await runPreStep(ctx, { agent: agent1, turn: 4, step: 1, signal: AbortSignal.timeout(5_000) }, [userMsg4])
  // No stale emittedNonEmpty entry left behind -> must NOT call invalidateSession.
  assert.equal(calls.invalidateSession, 1, 'agent/disposed must clear residentStateBySession so next session does not falsely invalidate')
  assert.equal(calls.prepareTurn, 5)
  assert.equal(t4s1.messages.some(m => m.source?.kind === 'ds-bot-own-memory'), true, 'recreated agent with same sessionId and epoch must re-inject MEMORY.md')
})

test('step === undefined fallback also short-circuits empty MEMORY.md for repeated triggerKey', async (t) => {
  const { ctx, calls } = await setupBridge(t)
  const userMsg = createUserMessage({
    id: 'same-trigger',
    content: [{ type: 'text', text: 'Same turn query' }],
    source: { kind: 'user' },
  })
  const agent = { id: 'm1', session: { id: 'm1', deriveMessages: () => [] } }

  await runPreStep(ctx, { agent, turn: 1, signal: AbortSignal.timeout(5_000) }, [userMsg])
  await runPreStep(ctx, { agent, turn: 1, signal: AbortSignal.timeout(5_000) }, [userMsg])
  assert.equal(calls.prepareTurn, 1)
  assert.equal(calls.invalidateSession, 0)
})

test('in-flight prepareTurn resolved after agent/disposed does not backfill snapshots or engine state', async (t) => {
  const { ctx, rt, calls, writeMemory } = await setupBridge(t)
  await writeMemory({
    file: 'project_beta.md',
    name: 'Beta Project',
    type: 'project',
    description: 'Beta rollout details',
    content: 'Beta rollout runs on Tuesday.',
  })

  let signalEntered
  let releaseStream
  let firstCall = true
  const entered = new Promise((resolve) => { signalEntered = resolve })
  const gate = new Promise((resolve) => { releaseStream = resolve })
  const seenPrompts = []
  const pausedStream = async function* (request) {
    const prompt = (request?.messages ?? []).map(m => textOf(m)).join('\n')
    seenPrompts.push(prompt)
    if (firstCall) {
      firstCall = false
      signalEntered()
      await gate
    }
    yield { type: 'text-delta', index: 0, text: '{"selected_memories":["bot:m1::project_beta.md"]}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  ctx.llm.stream = pausedStream
  rt.botModelServices.llm.stream = pausedStream

  const agent = { id: 'm1', session: { id: 'm1', deriveMessages: () => [] } }
  const userMsg1 = createUserMessage({
    id: 'inflight-dispose-1',
    content: [{ type: 'text', text: 'When does beta roll out?' }],
    source: { kind: 'user' },
  })
  const inFlightPromise = runPreStep(ctx, { agent, turn: 1, step: 1, signal: AbortSignal.timeout(5_000) }, [userMsg1])
  await entered
  await emitDisposed(ctx, agent)
  releaseStream()

  const staleRes = await inFlightPromise
  assert.equal(staleRes.messages.some(m => m.source?.kind === 'ds-bot-own-memory'), false, 'disposed in-flight call must not emit stale resident snapshot')
  assert.equal(staleRes.messages.some(m => m.source?.kind === 'ds-bot-memory-recall'), false, 'disposed in-flight call must not emit stale recall snapshot')
  assert.equal(calls.invalidateSession, 0, 'disposeSession must handle teardown without false invalidateSession')

  const userMsg2 = createUserMessage({
    id: 'inflight-dispose-2',
    content: [{ type: 'text', text: 'Tell me about beta rollout again' }],
    source: { kind: 'user' },
  })
  const recreatedRes = await runPreStep(ctx, { agent, turn: 1, step: 1, signal: AbortSignal.timeout(5_000) }, [userMsg2])
  assert.equal(recreatedRes.messages.some(m => m.source?.kind === 'ds-bot-own-memory'), true, 'recreated session must still inject MEMORY.md')
  assert.equal(recreatedRes.messages.some(m => m.source?.kind === 'ds-bot-memory-recall'), true, 'recreated session must still recall unsurfaced memory')
  assert.match(seenPrompts[1] ?? '', /project_beta\.md/, 'stale in-flight call must not mark memory surfaced')
})

test('in-flight prepareTurn resolved after invalidateSession does not backfill indexInjected, surfacedFiles, or resident state', async (t) => {
  const { ctx, rt, writeMemory } = await setupBridge(t)
  await writeMemory({
    file: 'project_gamma.md',
    name: 'Gamma Project',
    type: 'project',
    description: 'Gamma launch plan',
    content: 'Gamma launch is on Thursday.',
  })

  let signalEntered
  let releaseStream
  let firstCall = true
  const entered = new Promise((resolve) => { signalEntered = resolve })
  const gate = new Promise((resolve) => { releaseStream = resolve })
  const seenPrompts = []
  const pausedStream = async function* (request) {
    const prompt = (request?.messages ?? []).map(m => textOf(m)).join('\n')
    seenPrompts.push(prompt)
    if (firstCall) {
      firstCall = false
      signalEntered()
      await gate
    }
    yield { type: 'text-delta', index: 0, text: '{"selected_memories":["bot:m1::project_gamma.md"]}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  ctx.llm.stream = pausedStream
  rt.botModelServices.llm.stream = pausedStream

  const agent = { id: 'm1', session: { id: 'm1', deriveMessages: () => [] } }
  const userMsg1 = createUserMessage({
    id: 'inflight-inv-1',
    content: [{ type: 'text', text: 'When is gamma launching?' }],
    source: { kind: 'user' },
  })
  const inFlightPromise = runPreStep(ctx, { agent, turn: 1, step: 1, signal: AbortSignal.timeout(5_000) }, [userMsg1])
  await entered
  rt.externalMemoryBridge.invalidateSession('m1')
  releaseStream()

  const staleRes = await inFlightPromise
  assert.equal(staleRes.messages.some(m => m.source?.kind === 'ds-bot-own-memory'), false, 'invalidated in-flight call must not emit stale resident snapshot')
  assert.equal(staleRes.messages.some(m => m.source?.kind === 'ds-bot-memory-recall'), false, 'invalidated in-flight call must not emit stale recall snapshot')

  const userMsg2 = createUserMessage({
    id: 'inflight-inv-2',
    content: [{ type: 'text', text: 'Check gamma launch plan again' }],
    source: { kind: 'user' },
  })
  const nextRes = await runPreStep(ctx, { agent, turn: 1, step: 1, signal: AbortSignal.timeout(5_000) }, [userMsg2])
  assert.equal(nextRes.messages.some(m => m.source?.kind === 'ds-bot-own-memory'), true, 'next turn after invalidate must re-inject MEMORY.md')
  assert.equal(nextRes.messages.some(m => m.source?.kind === 'ds-bot-memory-recall'), true, 'next turn after invalidate must still recall gamma memory')
  assert.match(seenPrompts[1] ?? '', /project_gamma\.md/, 'invalidated in-flight call must not mark gamma memory surfaced')
})

test('High 4: clearing team memory mid-flight discards stale prepareTurn result and next turn sees empty team state', async (t) => {
  const { ctx, rt, writeMemory } = await setupBridge(t)
  await writeMemory({
    scope: 'team',
    file: 'feedback_team_clear.md',
    name: 'Team Clear Rule',
    type: 'feedback',
    description: 'Team rule that will be cleared mid-flight',
    content: 'TEAM_STALE_SECRET_BODY',
  })

  let signalEntered
  let releaseStream
  let firstCall = true
  const entered = new Promise((resolve) => { signalEntered = resolve })
  const gate = new Promise((resolve) => { releaseStream = resolve })
  const pausedStream = async function* () {
    if (firstCall) {
      firstCall = false
      signalEntered()
      await gate
    }
    yield { type: 'text-delta', index: 0, text: '{"selected_memories":["team::feedback_team_clear.md"]}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  ctx.llm.stream = pausedStream
  rt.botModelServices.llm.stream = pausedStream

  const agent = { id: 'm1', session: { id: 'm1', deriveMessages: () => [] } }
  const userMsg1 = createUserMessage({
    id: 'team-clear-1',
    content: [{ type: 'text', text: 'What is our team rule?' }],
    source: { kind: 'user' },
  })
  const inFlightPromise = runPreStep(ctx, { agent, turn: 1, step: 1, signal: AbortSignal.timeout(5_000) }, [userMsg1])
  await entered
  await rt.externalMemoryBridge.memoryEndpoint('memory-clear', { botId: 'm1', scope: 'team' })
  releaseStream()

  const staleRes = await inFlightPromise
  assert.equal(staleRes.messages.some(m => m.source?.kind === 'ds-bot-own-memory'), false, 'cleared team memory must not emit stale residentIndex')
  assert.equal(staleRes.messages.some(m => m.source?.kind === 'ds-bot-memory-recall'), false, 'cleared team memory must not emit stale recalledText')
  assert.equal(staleRes.messages.some(m => textOf(m).includes('TEAM_STALE_SECRET_BODY')), false)

  const userMsg2 = createUserMessage({
    id: 'team-clear-2',
    content: [{ type: 'text', text: 'Check team rule again' }],
    source: { kind: 'user' },
  })
  const nextRes = await runPreStep(ctx, { agent, turn: 2, step: 1, signal: AbortSignal.timeout(5_000) }, [userMsg2])
  assert.equal(nextRes.messages.some(m => textOf(m).includes('feedback_team_clear.md')), false, 'next turn must see cleared team state')
  assert.equal(nextRes.messages.some(m => textOf(m).includes('TEAM_STALE_SECRET_BODY')), false)
})

test('Round-3: group chat history never leaks into private Bot DM sessionsForScope while team clear invalidates both via readerSessionsForScope', async (t) => {
  const teamWithRoom = {
    ...TEAM,
    rooms: {
      r1: {
        id: 'r1',
        name: 'Launch',
        named: true,
        members: ['m1'],
        admin: 'm1',
        mode: 'everyone',
        notice: '',
        sessions: { m1: 'g1' },
        seq: 1,
        log: [],
      },
    },
  }
  const historyRecords = {
    g1: [
      { event: { seq: 1, type: 'user/message', data: { source: { kind: 'user', rpcId: 'web-1' }, content: [{ type: 'text', text: 'Group secret GROUP_ONLY_SECRET_999' }] } } },
    ],
    m1: [
      { event: { seq: 1, type: 'user/message', data: { source: { kind: 'user', rpcId: 'web-2' }, content: [{ type: 'text', text: 'DM fact DM_ONLY_FACT_111' }] } } },
    ],
  }
  const requestedSessions = []
  const { ctx, rt, handle, writeMemory } = await setupBridge(t, {
    team: teamWithRoom,
    events: async ({ address, beforeSeq, maxMessages }) => {
      requestedSessions.push(address.sessionId)
      const all = (historyRecords[address.sessionId] ?? []).filter(r => beforeSeq === undefined || r.event.seq < beforeSeq)
      const records = maxMessages === undefined ? all : all.slice(-maxMessages)
      return { records, hasMore: records.length < all.length }
    },
  })

  const invalidatedSids = []
  const origInvalidate = handle.invalidateSession.bind(handle)
  handle.invalidateSession = (sid) => {
    invalidatedSids.push(sid)
    return origInvalidate(sid)
  }

  await writeMemory({
    scope: 'team',
    file: 'feedback_shared.md',
    name: 'Shared Team Rule',
    type: 'feedback',
    description: 'Shared rule for DM and group',
    content: 'SHARED_TEAM_RULE_TEXT',
  })

  const groupAgent = { id: 'g1', session: { id: 'g1', deriveMessages: () => [] } }
  const dmAgent = { id: 'm1', session: { id: 'm1', deriveMessages: () => [] } }

  // Group session reads [own, group, team], registering g1 in trackedScopesBySession.
  await runPreStep(ctx, { agent: groupAgent, turn: 1, step: 1, signal: AbortSignal.timeout(5_000) }, [
    createUserMessage({ id: 'grp-1', content: [{ type: 'text', text: 'Hello group' }], source: { kind: 'user' } }),
  ])

  // Clear request log, then run DM query asking about GROUP_ONLY_SECRET_999.
  // sessionsForScope('bot:m1') must NEVER include 'g1'.
  requestedSessions.length = 0
  const dmRes = await runPreStep(ctx, { agent: dmAgent, turn: 1, step: 1, signal: AbortSignal.timeout(5_000) }, [
    createUserMessage({ id: 'dm-1', content: [{ type: 'text', text: 'earlier do you remember GROUP_ONLY_SECRET_999?' }], source: { kind: 'user' } }),
  ])
  assert.equal(requestedSessions.includes('g1'), false, `DM history lookup must never read group session g1; saw ${JSON.stringify(requestedSessions)}`)
  assert.equal(
    dmRes.messages.some(m => m.source?.kind === 'ds-bot-memory-recall' && textOf(m).includes('GROUP_ONLY_SECRET_999')),
    false,
    'group secret must never leak into private DM recall',
  )

  // Verify clearing team memory invalidates BOTH g1 and m1 via readerSessionsForScope('team').
  invalidatedSids.length = 0
  await rt.externalMemoryBridge.memoryEndpoint('memory-clear', { botId: 'm1', scope: 'team' })
  assert.equal(invalidatedSids.includes('g1'), true, `expected g1 invalidated on team clear; saw ${JSON.stringify(invalidatedSids)}`)
  assert.equal(invalidatedSids.includes('m1'), true, `expected m1 invalidated on team clear; saw ${JSON.stringify(invalidatedSids)}`)
})

test('Round-3: contextRuntime.bumpEpoch during prepareTurn retries once and emits epoch 1 snapshot instead of epoch 0', async (t) => {
  const { ctx, rt, writeMemory } = await setupBridge(t)
  const contextRuntime = ensureContextRuntime(rt)
  await writeMemory({
    file: 'project_epoch.md',
    name: 'Epoch Project',
    type: 'project',
    description: 'Epoch bump test memory',
    content: 'EPOCH_RETRY_CONTENT',
  })

  let signalEntered
  let releaseStream
  let firstCall = true
  const entered = new Promise((resolve) => { signalEntered = resolve })
  const gate = new Promise((resolve) => { releaseStream = resolve })
  const pausedStream = async function* () {
    if (firstCall) {
      firstCall = false
      signalEntered()
      await gate
    }
    yield { type: 'text-delta', index: 0, text: '{"selected_memories":["bot:m1::project_epoch.md"]}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  ctx.llm.stream = pausedStream
  rt.botModelServices.llm.stream = pausedStream

  const agent = { id: 'm1', session: { id: 'm1', deriveMessages: () => [] } }
  const inFlight = runPreStep(ctx, { agent, turn: 1, step: 1, signal: AbortSignal.timeout(5_000) }, [
    createUserMessage({ id: 'ep-1', content: [{ type: 'text', text: 'Check epoch project' }], source: { kind: 'user' } }),
  ])
  await entered
  contextRuntime.bumpEpoch('m1', 'test-mid-flight-bump')
  releaseStream()

  const res = await inFlight
  const resident = res.messages.find(m => m.source?.kind === 'ds-bot-own-memory')
  assert.ok(resident, 'retry after mid-flight bumpEpoch must still emit resident snapshot')
  assert.equal(resident.source.epoch, 1, 'must emit epoch 1 snapshot, never stale epoch 0')
})
