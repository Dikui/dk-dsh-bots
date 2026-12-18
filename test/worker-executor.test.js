import { test as nodeTest } from 'node:test'

// Every fake run is immediate; a bounded test deadline turns a stalled fixture
// into a fast failure instead of hanging the suite.
const test = (name, fn) => nodeTest(name, { timeout: 5000 }, fn)
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeWorker } from '../src/host/worker-executor.js'
import { buildWorkerPrompt } from '../src/host/worker-context.js'

const NEW_SESSION = 'session-dk-worker-new-1'
const RESUME_SESSION = 'session-dk-worker-resumed-1'

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

// Only fake Bot, Worker, model service, Agent and Session objects are used. A
// real temporary folder satisfies the directory validator's canonical-path check.
function fixture(t, { bot: botOverrides, state: stateOverrides = {} } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bots-worker-executor-')))
  const work = join(root, 'work')
  const other = join(root, 'other')
  const home = join(root, 'home')
  mkdirSync(work)
  mkdirSync(other)
  mkdirSync(home)
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const bot = {
    id: 'bot-owner', name: 'Owner Bot', sessionId: 'chat-home', workDir: work,
    model: 'provider-a/model-a', effort: 'high', ...botOverrides,
  }
  const state = {
    canOwn: true, allowed: true, policy: true, model: bot.model, effort: 'high',
    overrideResolved: undefined, resolveError: undefined, selectError: undefined,
    desiredError: undefined, onFollowup: undefined, onSelect: undefined, onBind: undefined,
    onFlush: undefined, cancelThrows: false, ...stateOverrides,
  }
  const calls = {
    canOwn: [], creates: [], binds: [], agentsResolved: [], desired: [], resolved: [],
    efforts: [], scopes: [], selects: [], followups: [], flushes: [], cancels: [],
    allowed: [], policies: [], warnings: [], order: [],
  }
  const records = new Map()
  const agents = new Map()
  const listeners = new Set()

  function emit(sessionId, type, data, fixedSeq) {
    const agent = ensureAgent(sessionId)
    const seq = fixedSeq === undefined ? agent.session.seq : fixedSeq
    if (fixedSeq === undefined) agent.session.seq += 1
    const event = { type, seq, data }
    for (const listener of listeners) listener({ id: sessionId }, event)
  }
  function ensureAgent(sessionId) {
    if (agents.has(sessionId)) return agents.get(sessionId)
    const agent = {
      id: sessionId,
      session: { id: sessionId, seq: 20 },
      followup(message) {
        calls.followups.push({ sessionId, message })
        return state.onFollowup?.({ agent, sessionId, message, emit: agent.emit })
      },
      cancel(cause) {
        calls.cancels.push({ sessionId, cause })
        if (state.cancelThrows) throw new Error('cancel exploded')
      },
      emit(type, data, seq) { emit(sessionId, type, data, seq) },
    }
    agents.set(sessionId, agent)
    return agent
  }

  const localRef = ref => {
    if (typeof ref !== 'string') return false
    const plain = ref.startsWith('dk-bots:') ? ref.slice(8) : ref
    return plain.startsWith('local-')
  }
  const rt = {
    home,
    workerGuard: { ready: true },
    teamFolder: () => work,
    extraDirsOf: () => [],
    botOf: id => id === bot.id ? bot : undefined,
    chatOf: id => id === bot.id ? bot.sessionId : undefined,
    workerOf: sessionId => records.get(sessionId),
    canOwnAgents() {
      calls.canOwn.push(true)
      if (state.canOwn instanceof Error) throw state.canOwn
      return state.canOwn
    },
    botToolAllowed(sessionId, tool) {
      calls.allowed.push({ sessionId, tool })
      return state.allowed === true && sessionId === bot.sessionId && (tool === 'read' || tool === 'write')
    },
    botAccessPolicy: {
      evaluateTool(sessionId, tool) {
        calls.policies.push({ sessionId, tool })
        return { allow: state.policy === true }
      },
    },
    ctx: {
      on(type, listener) {
        if (type !== 'session/event') return () => {}
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      sessions: {
        async flush(session) {
          calls.flushes.push(session.id)
          if (state.onFlush) return await state.onFlush(session)
          return true
        },
      },
    },
    async createManagedSession(request) {
      calls.creates.push(request)
      calls.order.push('create-start')
      const sessionId = state.newSessionId ?? NEW_SESSION
      await request.beforeWorkerCreate(sessionId)
      calls.order.push('create-end')
      return { sessionId }
    },
    async resolveAgent(sessionId) {
      calls.agentsResolved.push(sessionId)
      if (!records.has(sessionId) && !agents.has(sessionId)) {
        throw Object.assign(new Error(`session ${sessionId} not found`), { code: 'session/not-found' })
      }
      return ensureAgent(sessionId)
    },
    async desiredModel(b) {
      calls.desired.push(b.id)
      if (state.desiredError) throw state.desiredError
      return state.model
    },
    async resolveModel(text, scope) {
      calls.resolved.push({ text, scope })
      if (state.resolveError) throw state.resolveError
      if (state.resolveModel) return await state.resolveModel(text, scope)
      return state.overrideResolved ?? text
    },
    async desiredEffort(b, ref, scope) {
      calls.efforts.push({ botId: b.id, ref, scope })
      return typeof state.effort === 'function' ? await state.effort(ref, scope) : state.effort
    },
    async sessionModelScope(sessionId, fallback, ref) {
      calls.scopes.push({ sessionId, fallback, ref })
      return state.scope ?? fallback
    },
    async selectSessionModel(sessionId, selection, options) {
      calls.selects.push({ sessionId, selection, options })
      if (state.onSelect) await state.onSelect({ sessionId, selection, options })
      if (state.selectError) throw state.selectError
      if (typeof state.selectReturn === 'function') return state.selectReturn(selection)
      if (state.selectReturn !== undefined) return state.selectReturn
      return { selected: { ...selection } }
    },
    isLocalAgentRef: localRef,
    isLocalAgentRoute: ref => localRef(ref),
    localAgentBadge: ref => localRef(ref) ? { label: 'Local CLI' } : undefined,
    warn: (...args) => calls.warnings.push(args),
  }

  const rig = {
    rt, bot, state, calls, records, agents, work, other,
    agent: ensureAgent,
    emit,
    newRun(workerOverrides = {}, runOverrides = {}) {
      const worker = { id: 'worker-1', botId: bot.id, cwd: work, mode: 'read', title: 'Read docs', ...workerOverrides }
      const run = { id: 'run-1', prompt: 'Inspect the documentation', ...runOverrides }
      const bind = async sessionId => {
        calls.binds.push(sessionId)
        calls.order.push('bind')
        if (state.onBind) await state.onBind(sessionId)
        records.set(sessionId, { ...worker, sessionId })
      }
      return { worker, run, bind }
    },
    resume(workerOverrides = {}, runOverrides = {}) {
      const worker = {
        id: 'worker-resumed', botId: bot.id, cwd: work, mode: 'read', title: 'Prior work',
        sessionId: RESUME_SESSION, ...workerOverrides,
      }
      records.set(worker.sessionId, { ...worker })
      const run = { id: 'run-resumed', prompt: 'Continue the task', ...runOverrides }
      const bind = async sessionId => {
        calls.binds.push(sessionId)
        throw new Error('a resumed Worker must not be rebound')
      }
      return { worker, run, bind }
    },
  }
  return rig
}

function finishTurn(agent, text, { turn = 1, content } = {}) {
  agent.emit('turn/start', { turn })
  agent.emit('assistant/message', {
    turn, step: 1,
    message: { role: 'assistant', content: content ?? [{ type: 'text', text }] },
  })
  agent.emit('turn/end', { turn, reason: { kind: 'completed' } })
}

test('new Worker binds before creation finishes, inherits its owner model and returns the final text', async t => {
  const rig = fixture(t)
  const { rt, bot, state, calls } = rig
  const { worker, run, bind } = rig.newRun()
  state.onFollowup = ({ agent }) => {
    agent.emit('turn/start', { turn: 7 })
    agent.emit('assistant/message', { turn: 7, step: 1, message: { content: [{ type: 'text', text: 'working draft' }] } })
    agent.emit('assistant/message', {
      turn: 7, step: 2,
      message: {
        content: [
          { type: 'reasoning', text: 'private reasoning' },
          { type: 'text', text: '  Finished: 3 files inspected  ' },
          { type: 'tool_use', id: 'call-1', name: 'read', input: {} },
          { type: 'text', text: 'No changes made.' },
        ],
      },
    })
    agent.emit('turn/end', { turn: 7, reason: { kind: 'completed' } })
  }

  const text = await executeWorker(rt, { worker, run, bind })

  assert.equal(text, 'Finished: 3 files inspected  \nNo changes made.')
  assert.equal(calls.creates.length, 1)
  const request = calls.creates[0]
  assert.deepEqual(Object.keys(request).sort(), ['beforeWorkerCreate', 'cwd', 'workerId'])
  assert.equal(request.cwd, rig.work)
  assert.equal(request.workerId, worker.id)
  assert.equal(typeof request.beforeWorkerCreate, 'function')
  assert.deepEqual(calls.order, ['create-start', 'bind', 'create-end'])
  assert.deepEqual(calls.binds, [NEW_SESSION])
  assert.deepEqual(calls.agentsResolved, [NEW_SESSION])
  assert.equal(rig.records.get(NEW_SESSION).sessionId, NEW_SESSION)

  assert.deepEqual(calls.desired, [bot.id])
  assert.deepEqual(calls.scopes, [{ sessionId: NEW_SESSION, fallback: { cwd: rig.work }, ref: bot.model }])
  assert.deepEqual(calls.efforts, [{ botId: bot.id, ref: bot.model, scope: { cwd: rig.work } }])
  assert.deepEqual(calls.selects, [{
    sessionId: NEW_SESSION,
    selection: { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' },
    options: { modelScope: { cwd: rig.work } },
  }])

  assert.equal(calls.followups.length, 1)
  const { message } = calls.followups[0]
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'user')
  assert.equal(message.content.length, 1)
  assert.equal(message.content[0].type, 'text')
  assert.equal(message.content[0].text, buildWorkerPrompt({
    worker: { ...worker, sessionId: NEW_SESSION }, run, bot,
  }))
  assert.match(message.content[0].text, /Mode: read-only\./)
  assert.match(message.content[0].text, /Inspect the documentation/)
  assert.deepEqual(calls.flushes, [NEW_SESSION])
  assert.deepEqual(calls.cancels, [])
  assert.deepEqual(calls.warnings, [])
})

test('resumed Worker reuses its bound Session, applies inherited model and ignores outside-turn events', async t => {
  const rig = fixture(t)
  const { rt, bot, state, calls } = rig
  const { worker, run, bind } = rig.resume()
  const agent = rig.agent(RESUME_SESSION)
  const baseline = agent.session.seq
  state.onFollowup = ({ agent: live }) => {
    // An event committed before this follow-up is outside the new turn.
    live.emit('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'old answer' }] } }, baseline - 1)
    live.emit('turn/end', { turn: 1, reason: { kind: 'completed' } }, baseline - 1)
    // A stale closer with no opener for this turn is not this run's completion.
    live.emit('turn/end', { turn: 1, reason: { kind: 'completed' } }, baseline)
    live.emit('turn/start', { turn: 2 })
    live.emit('assistant/message', { turn: 2, step: 1, message: { content: [{ type: 'text', text: 'Resumed result' }] } })
    live.emit('turn/end', { turn: 2, reason: { kind: 'completed' } })
  }

  const text = await executeWorker(rt, { worker, run, bind })

  assert.equal(text, 'Resumed result')
  assert.deepEqual(calls.binds, [])
  assert.equal(calls.creates.length, 0)
  assert.deepEqual(calls.agentsResolved, [RESUME_SESSION])
  assert.deepEqual(calls.desired, [bot.id])
  assert.equal(calls.selects.length, 1)
  assert.equal(calls.selects[0].selection.provider, 'provider-a')
  assert.equal(calls.selects[0].options.force, undefined)
  assert.equal(calls.followups.length, 1)
  assert.equal(calls.followups[0].message.content[0].text, buildWorkerPrompt({ worker, run, bot }))
  assert.deepEqual(calls.flushes, [RESUME_SESSION])
})

test('explicit model override is resolved, forced, and does not inherit the owner model', async t => {
  const rig = fixture(t)
  const { rt, state, calls } = rig
  const scope = { cwd: rig.work, scoped: true }
  state.overrideResolved = 'vendor-b/override-v2'
  state.effort = 'low'
  state.scope = scope
  const { worker, run, bind } = rig.resume({ model: 'vendor-b/alias-v2' })
  state.onFollowup = ({ agent }) => finishTurn(agent, 'override result')

  const text = await executeWorker(rt, { worker, run, bind })

  assert.equal(text, 'override result')
  assert.deepEqual(calls.desired, [])
  assert.deepEqual(calls.resolved, [{ text: 'vendor-b/alias-v2', scope: { cwd: rig.work } }])
  assert.deepEqual(calls.scopes, [{ sessionId: RESUME_SESSION, fallback: { cwd: rig.work }, ref: 'vendor-b/override-v2' }])
  assert.deepEqual(calls.efforts, [{ botId: rig.bot.id, ref: 'vendor-b/override-v2', scope }])
  assert.deepEqual(calls.selects, [{
    sessionId: RESUME_SESSION,
    selection: { provider: 'vendor-b', model: 'override-v2', reasoningEffort: 'low' },
    options: { modelScope: scope, force: true },
  }])
})

test('null model and null sessionId mean inherit and create a fresh Worker Session', async t => {
  const rig = fixture(t, { state: { overrideResolved: 'unused/unused' } })
  const { rt, calls } = rig
  const { worker, run, bind } = rig.newRun({ model: null, sessionId: null })
  rig.state.onFollowup = ({ agent }) => finishTurn(agent, 'defaulted')

  assert.equal(await executeWorker(rt, { worker, run, bind }), 'defaulted')
  assert.deepEqual(calls.binds, [NEW_SESSION])
  assert.equal(calls.resolved.length, 0)
  assert.deepEqual(calls.selects[0].selection, { provider: 'provider-a', model: 'model-a', reasoningEffort: 'high' })
})

test('a Bot with no configured model leaves the host model default alone', async t => {
  const rig = fixture(t, { bot: { model: null }, state: { model: undefined } })
  const { worker, run, bind } = rig.resume()
  rig.state.onFollowup = ({ agent }) => finishTurn(agent, 'host default')

  assert.equal(await executeWorker(rig.rt, { worker, run, bind }), 'host default')
  assert.deepEqual(rig.calls.desired, [rig.bot.id])
  assert.equal(rig.calls.selects.length, 0)
  assert.equal(rig.calls.followups.length, 1)
})

test('unsupported model override shapes are rejected before creating or resolving a Session', async t => {
  const rig = fixture(t)
  for (const model of [{ provider: 'provider-a', model: 'model-a' }, '', '   ', 7, false]) {
    const { worker, run, bind } = rig.newRun({ model })
    await assert.rejects(
      executeWorker(rig.rt, { worker, run, bind }),
      error => error.code === 'worker/model-unsupported',
    )
  }
  assert.deepEqual(rig.calls.creates, [])
  assert.deepEqual(rig.calls.binds, [])
  assert.deepEqual(rig.calls.agentsResolved, [])
  assert.deepEqual(rig.calls.followups, [])
})

test('an unavailable override is rejected without sending a prompt', async t => {
  const rig = fixture(t)
  rig.state.resolveError = new Error('Model missing/ref is not available')
  const { worker, run, bind } = rig.resume({ model: 'missing/ref' })

  await assert.rejects(
    executeWorker(rig.rt, { worker, run, bind }),
    error => error.code === 'worker/model-unsupported' && /missing\/ref is not available/.test(error.message),
  )
  assert.deepEqual(rig.calls.agentsResolved, [RESUME_SESSION])
  assert.equal(rig.calls.selects.length, 0)
  assert.equal(rig.calls.followups.length, 0)
  assert.deepEqual(rig.calls.cancels, [])
})

test('local CLI models are refused both through overrides and inherited Bot configuration', async t => {
  for (const [name, setup] of [
    ['override', rig => {
      rig.state.overrideResolved = 'local-cli/model-x'
      return rig.resume({ model: 'local-cli/model-x' })
    }],
    ['encoded override', rig => {
      rig.state.overrideResolved = 'dk-bots:local-cli/model-x'
      return rig.resume({ model: 'dk-bots:local-cli/model-x' })
    }],
    ['inherited', rig => {
      rig.state.model = 'local-agent/model-y'
      return rig.resume()
    }],
  ]) {
    await t.test(name, async t => {
      const rig = fixture(t)
      const { worker, run, bind } = setup(rig)
      await assert.rejects(
        executeWorker(rig.rt, { worker, run, bind }),
        error => error.code === 'worker/model-unsupported' && /Local agent models/.test(error.message),
      )
      assert.equal(rig.calls.selects.length, 0)
      assert.equal(rig.calls.followups.length, 0)
      assert.deepEqual(rig.calls.cancels, [])
    })
  }
})

test('selection must report a compatible applied route; read-only or mismatched outcomes fail closed', async t => {
  for (const [name, selectReturn, code] of [
    ['undefined read-only result', undefined, 'worker/model-unavailable'],
    ['empty result', {}, 'worker/model-unavailable'],
    ['wrong provider', () => ({ selected: { provider: 'provider-z', model: 'model-a' } }), 'worker/model-failed'],
    ['wrong model', () => ({ selected: { provider: 'provider-a', model: 'model-z' } }), 'worker/model-failed'],
  ]) {
    await t.test(name, async t => {
      const rig = fixture(t)
      rig.state.selectReturn = selectReturn
      // Undefined means the default fixture result; use a dedicated hook to
      // simulate selectSessionModel resolving without applying anything.
      if (selectReturn === undefined) rig.state.selectReturn = () => undefined
      const { worker, run, bind } = rig.resume()
      await assert.rejects(executeWorker(rig.rt, { worker, run, bind }), error => error.code === code)
      assert.equal(rig.calls.selects.length, 1)
      assert.equal(rig.calls.followups.length, 0)
      assert.deepEqual(rig.calls.cancels, [])
    })
  }
})

test('an encoded dk-bots provider prefix in a reported selection is accepted', async t => {
  const rig = fixture(t)
  rig.state.selectReturn = selection => ({ selected: { ...selection, provider: `dk-bots:${selection.provider}` } })
  const { worker, run, bind } = rig.resume()
  rig.state.onFollowup = ({ agent }) => finishTurn(agent, 'prefixed route')
  assert.equal(await executeWorker(rig.rt, { worker, run, bind }), 'prefixed route')
})

test('failed or incomplete turns reject with their reason and never return partial drafts', async t => {
  const cases = [
    ['structured error', { kind: 'error', error: { code: 'RATE_LIMITED', message: 'Wait and retry' } }, 'RATE_LIMITED', 'Wait and retry'],
    ['blocked', { kind: 'blocked' }, 'worker/blocked', 'blocked'],
    ['aborted turn', { kind: 'aborted', reason: { kind: 'user' } }, 'worker/aborted', 'aborted'],
    ['interrupted turn', { kind: 'interrupted' }, 'worker/interrupted', 'interrupted'],
    ['max tokens', { kind: 'max-tokens' }, 'worker/max-tokens', 'output limit'],
    ['unknown reason', { kind: 'mystery' }, 'worker/turn-failed', 'mystery'],
  ]
  for (const [name, reason, code, message] of cases) {
    await t.test(name, async t => {
      const rig = fixture(t)
      const { worker, run, bind } = rig.resume()
      rig.state.onFollowup = ({ agent }) => {
        agent.emit('turn/start', { turn: 3 })
        agent.emit('assistant/message', { turn: 3, step: 1, message: { content: [{ type: 'text', text: 'partial draft' }] } })
        agent.emit('turn/end', { turn: 3, reason })
      }
      await assert.rejects(
        executeWorker(rig.rt, { worker, run, bind }),
        error => error.code === code && error.message.includes(message),
      )
      assert.equal(rig.calls.followups.length, 1)
      assert.deepEqual(rig.calls.cancels, [])
      assert.deepEqual(rig.calls.flushes, [RESUME_SESSION])
    })
  }

  await t.test('completed turn with no assistant message', async t => {
    const rig = fixture(t)
    const { worker, run, bind } = rig.resume()
    rig.state.onFollowup = ({ agent }) => {
      agent.emit('turn/start', { turn: 1 })
      agent.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
    }
    await assert.rejects(executeWorker(rig.rt, { worker, run, bind }), error => error.code === 'worker/empty-result')
  })

  await t.test('completed turn whose final assistant message has no visible text', async t => {
    const rig = fixture(t)
    const { worker, run, bind } = rig.resume()
    rig.state.onFollowup = ({ agent }) => {
      agent.emit('turn/start', { turn: 1 })
      agent.emit('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'draft that must not leak' }] } })
      agent.emit('assistant/message', { turn: 1, step: 2, message: { content: [{ type: 'reasoning', text: 'thinking only' }] } })
      agent.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
    }
    await assert.rejects(executeWorker(rig.rt, { worker, run, bind }), error => error.code === 'worker/empty-result')
  })
})

test('malformed worker arguments fail before any runtime side effect', async t => {
  const rig = fixture(t)
  const base = rig.newRun()
  const badRuns = [
    [rig.rt, { ...base, worker: null }],
    [rig.rt, { ...base, run: null }],
    [rig.rt, { ...base, worker: { ...base.worker, cwd: 'relative/path' } }],
    [rig.rt, { ...base, worker: { ...base.worker, mode: 'admin' } }],
    [rig.rt, { ...base, worker: { ...base.worker, id: '' } }],
    [rig.rt, { ...base, run: { id: 'r', prompt: '   ' } }],
    [rig.rt, { ...base, worker: { ...base.worker, sessionId: 'session-regular-chat' } }],
  ]
  for (const [rt, args] of badRuns) {
    await assert.rejects(executeWorker(rt, args), error => error.code === 'worker/invalid')
  }
  assert.deepEqual(rig.calls.creates, [])
  assert.deepEqual(rig.calls.binds, [])
  assert.deepEqual(rig.calls.agentsResolved, [])
  assert.deepEqual(rig.calls.followups, [])
})

test('a runtime that cannot own agents is rejected for new and resumed Workers', async t => {
  for (const canOwn of [false, new Error('not owner')]) {
    const rig = fixture(t, { state: { canOwn } })
    const fresh = rig.newRun()
    await assert.rejects(executeWorker(rig.rt, fresh), error => error.code === 'worker/unavailable')
    const resumed = rig.resume()
    await assert.rejects(executeWorker(rig.rt, resumed), error => error.code === 'worker/unavailable')
    assert.deepEqual(rig.calls.creates, [])
    assert.deepEqual(rig.calls.binds, [])
    assert.deepEqual(rig.calls.agentsResolved, [])
    assert.deepEqual(rig.calls.selects, [])
  }
})

test('a new Session returned without binding or with a non-Worker id is never executed', async t => {
  await t.test('missing prefix', async t => {
    const rig = fixture(t, { state: { newSessionId: 'session-main-chat' } })
    const { worker, run, bind } = rig.newRun()
    await assert.rejects(executeWorker(rig.rt, { worker, run, bind }), error => error.code === 'worker/binding')
    assert.deepEqual(rig.calls.agentsResolved, [])
    assert.equal(rig.calls.followups.length, 0)
  })
  await t.test('binding callback skipped', async t => {
    const rig = fixture(t)
    const { worker, run, bind } = rig.newRun()
    rig.rt.createManagedSession = async () => ({ sessionId: NEW_SESSION })
    await assert.rejects(executeWorker(rig.rt, { worker, run, bind }), error => error.code === 'worker/binding')
    assert.deepEqual(rig.calls.binds, [])
    assert.deepEqual(rig.calls.agentsResolved, [])
  })
  await t.test('binding callback uses another Session id', async t => {
    const rig = fixture(t)
    const { worker, run, bind } = rig.newRun()
    rig.rt.createManagedSession = async request => {
      await request.beforeWorkerCreate('session-dk-worker-other')
      return { sessionId: NEW_SESSION }
    }
    await assert.rejects(executeWorker(rig.rt, { worker, run, bind }), error => error.code === 'worker/binding')
    assert.deepEqual(rig.calls.binds, ['session-dk-worker-other'])
    assert.deepEqual(rig.calls.agentsResolved, [])
  })
})

test('missing or mismatched live Worker identity never resolves or sends', async t => {
  await t.test('missing record', async t => {
    const rig = fixture(t)
    const { worker, run, bind } = rig.newRun()
    rig.rt.createManagedSession = async request => {
      await request.beforeWorkerCreate(NEW_SESSION)
      rig.records.delete(NEW_SESSION)
      return { sessionId: NEW_SESSION }
    }
    await assert.rejects(executeWorker(rig.rt, { worker, run, bind }), error => error.code === 'worker/identity')
    assert.deepEqual(rig.calls.agentsResolved, [])
  })
  await t.test('changed mode in active record', async t => {
    const rig = fixture(t)
    const { worker, run, bind } = rig.resume()
    rig.records.set(RESUME_SESSION, { ...worker, mode: 'write' })
    await assert.rejects(executeWorker(rig.rt, { worker, run, bind }), error => error.code === 'worker/identity')
    assert.deepEqual(rig.calls.agentsResolved, [])
  })
})

test('guard denial stops an unauthorized Worker before model selection and before sending', async t => {
  await t.test('tool access denied', async t => {
    const rig = fixture(t, { state: { allowed: false } })
    const { worker, run, bind } = rig.resume()
    await assert.rejects(
      executeWorker(rig.rt, { worker, run, bind }),
      error => error.code === 'worker-guard/denied' && /Private Worker access denied/.test(error.message),
    )
    assert.ok(rig.calls.allowed.length >= 1)
    assert.deepEqual(rig.calls.desired, [])
    assert.deepEqual(rig.calls.selects, [])
    assert.equal(rig.calls.followups.length, 0)
  })
  await t.test('access policy denied', async t => {
    const rig = fixture(t, { state: { policy: false } })
    const { worker, run, bind } = rig.resume()
    await assert.rejects(executeWorker(rig.rt, { worker, run, bind }), error => error.code === 'worker-guard/denied')
    assert.ok(rig.calls.policies.length >= 1)
    assert.deepEqual(rig.calls.selects, [])
    assert.equal(rig.calls.followups.length, 0)
  })
  await t.test('directory outside owner work folder', async t => {
    const rig = fixture(t)
    const { worker, run, bind } = rig.resume({ cwd: rig.other })
    await assert.rejects(executeWorker(rig.rt, { worker, run, bind }), error => error.code === 'worker-guard/denied')
    assert.deepEqual(rig.calls.selects, [])
    assert.equal(rig.calls.followups.length, 0)
  })
  await t.test('permission revoked while model is being selected', async t => {
    const rig = fixture(t)
    const { worker, run, bind } = rig.resume()
    rig.state.onSelect = () => { rig.state.allowed = false }
    await assert.rejects(executeWorker(rig.rt, { worker, run, bind }), error => error.code === 'worker-guard/denied')
    assert.equal(rig.calls.selects.length, 1)
    assert.equal(rig.calls.followups.length, 0)
    assert.deepEqual(rig.calls.cancels, [])
  })
})

test('a pre-aborted signal performs no side effects', async t => {
  const rig = fixture(t)
  const controller = new AbortController()
  const reason = new Error('already stopped')
  controller.abort(reason)
  const { worker, run, bind } = rig.newRun()
  await assert.rejects(executeWorker(rig.rt, { worker, run, signal: controller.signal, bind }), error => error === reason)
  assert.deepEqual(rig.calls.creates, [])
  assert.deepEqual(rig.calls.binds, [])
  assert.deepEqual(rig.calls.agentsResolved, [])
  assert.deepEqual(rig.calls.selects, [])
  assert.equal(rig.calls.followups.length, 0)
})

test('aborting while the turn runs cancels the agent and rejects even if cancel throws', async t => {
  const rig = fixture(t)
  rig.state.cancelThrows = true
  const entered = deferred()
  rig.state.onFollowup = () => { entered.resolve() }
  const { worker, run, bind } = rig.resume()
  const controller = new AbortController()
  const reason = new Error('stop the worker')
  const running = executeWorker(rig.rt, { worker, run, signal: controller.signal, bind })
  await entered.promise
  controller.abort(reason)
  await assert.rejects(running, error => error === reason)
  assert.deepEqual(rig.calls.cancels, [{ sessionId: RESUME_SESSION, cause: { kind: 'user' } }])
  assert.deepEqual(rig.calls.flushes, [])
  // Late turn events cannot settle or flush the cancelled run again.
  const agent = rig.agent(RESUME_SESSION)
  finishTurn(agent, 'too late')
  controller.abort(new Error('second abort'))
  assert.equal(rig.calls.cancels.length, 1)
  assert.equal(rig.calls.flushes.length, 0)
})

test('aborting during model selection rejects before sending and does not cancel an idle agent', async t => {
  const rig = fixture(t)
  const entered = deferred()
  const release = deferred()
  rig.state.onSelect = async () => {
    entered.resolve()
    await release.promise
  }
  const { worker, run, bind } = rig.resume()
  const controller = new AbortController()
  const reason = new Error('revoked during selection')
  const running = executeWorker(rig.rt, { worker, run, signal: controller.signal, bind })
  await entered.promise
  controller.abort(reason)
  release.resolve()
  await assert.rejects(running, error => error === reason)
  assert.equal(rig.calls.selects.length, 1)
  assert.equal(rig.calls.followups.length, 0)
  assert.deepEqual(rig.calls.cancels, [])
  assert.deepEqual(rig.calls.flushes, [])
})

test('a turn failure before a pending flush settles is handled once and still reaches the caller', async t => {
  const rig = fixture(t)
  const flushStarted = deferred()
  const releaseFlush = deferred()
  rig.state.onFollowup = ({ agent }) => {
    agent.emit('turn/start', { turn: 1 })
    agent.emit('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'PROVIDER_DOWN', message: 'provider unavailable' } } })
  }
  rig.state.onFlush = async () => {
    flushStarted.resolve()
    await releaseFlush.promise
    return true
  }
  const { worker, run, bind } = rig.resume()
  const running = executeWorker(rig.rt, { worker, run, bind })
  await flushStarted.promise
  // Turn end already rejected `completion`; yield so an unhandled rejection
  // would surface before the flush is released.
  await Promise.resolve()
  await Promise.resolve()
  releaseFlush.resolve()
  await assert.rejects(running, error => error.code === 'PROVIDER_DOWN' && error.message === 'provider unavailable')
  assert.deepEqual(rig.calls.cancels, [])
})

test('a host without a ready Worker guard is rejected before creating or resolving a Session', async t => {
  for (const workerGuard of [undefined, null, {}, { ready: false }, { ready: 'yes' }]) {
    const rig = fixture(t)
    rig.rt.workerGuard = workerGuard
    await assert.rejects(
      executeWorker(rig.rt, rig.newRun()),
      error => error.code === 'worker-guard/denied',
    )
    await assert.rejects(
      executeWorker(rig.rt, rig.resume()),
      error => error.code === 'worker-guard/denied',
    )
    assert.deepEqual(rig.calls.creates, [])
    assert.deepEqual(rig.calls.agentsResolved, [])
  }
})

test('the result waits for the Session flush after a completed turn', async t => {
  const rig = fixture(t)
  const flushStarted = deferred()
  const releaseFlush = deferred()
  rig.state.onFollowup = ({ agent }) => finishTurn(agent, 'persisted answer')
  rig.state.onFlush = async () => {
    flushStarted.resolve()
    await releaseFlush.promise
    return true
  }
  const { worker, run, bind } = rig.resume()
  let settled = false
  const running = executeWorker(rig.rt, { worker, run, bind }).then(
    value => { settled = true; return value },
    error => { settled = true; throw error },
  )
  await flushStarted.promise
  await Promise.resolve()
  assert.equal(settled, false)
  releaseFlush.resolve()
  assert.equal(await running, 'persisted answer')
  assert.equal(settled, true)
  assert.deepEqual(rig.calls.flushes, [RESUME_SESSION])
})

test('a flush failure before completion fails the run and cancels its live agent', async t => {
  const rig = fixture(t)
  rig.state.onFollowup = () => {}
  rig.state.onFlush = async () => { throw new Error('disk unavailable') }
  const { worker, run, bind } = rig.resume()
  await assert.rejects(
    executeWorker(rig.rt, { worker, run, bind }),
    error => error.message === 'disk unavailable',
  )
  assert.deepEqual(rig.calls.cancels, [{ sessionId: RESUME_SESSION, cause: { kind: 'user' } }])
})

test('guarded llm message creation and prompt builder failures do not send anything', async t => {
  const rig = fixture(t)
  const { worker, run, bind } = rig.resume()
  rig.rt.buildWorkerPrompt = () => '   '
  await assert.rejects(executeWorker(rig.rt, { worker, run, bind }), error => error.code === 'worker/prompt')
  assert.equal(rig.calls.followups.length, 0)
})

test('custom rt.buildWorkerPrompt is preferred over the shared builder', async t => {
  const rig = fixture(t)
  const { worker, run, bind } = rig.resume()
  let received
  rig.rt.buildWorkerPrompt = input => {
    received = input
    return `custom instruction\n${input.run.prompt}`
  }
  rig.state.onFollowup = ({ agent, message }) => {
    assert.equal(message.content[0].text, `custom instruction\n${run.prompt}`)
    finishTurn(agent, 'custom done')
  }
  assert.equal(await executeWorker(rig.rt, { worker, run, bind }), 'custom done')
  assert.equal(received.worker.sessionId, RESUME_SESSION)
  assert.equal(received.bot.id, rig.bot.id)
  assert.equal(received.run.id, run.id)
})
