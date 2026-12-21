import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { stableCacheKey } from '../src/host/cache-key.js'
import { install as installFacade } from '../src/host/memory-facade.js'
import { createMemoryEngine } from '../src/host/embedded-memory/bots.js'

const INFO = { reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }] } }

function fakeFacade({
  prefs = {},
  config = {},
  desired = 'deepseek/own',
  fallback = 'deepseek/fallback',
  info = INFO,
} = {}) {
  const calls = []
  const localCalls = []
  const tagged = []
  let assemble = async () => ({
    usage: { totalTokens: 10 },
    finish: { kind: 'stop' },
    blocks: () => [{ type: 'text', text: 'done' }],
  })
  let localAsk = async () => 'local answer'
  const rt = {
    ctx: {
      llm: { resolveModelInfo: async () => info },
      systemPrompt: { section() {} },
      effect: fn => fn(),
    },
    config,
    state: { prefs },
    desiredModel: async bot => bot?.desired ?? desired,
    defaultModel: async () => fallback,
    isLocalAgentRoute: provider => provider === 'local',
    chatOf: id => (id ? `chat:${id}` : undefined),
    tagUsage: (messages, tag) => tagged.push({ messages, tag }),
    assembleLlm: options => {
      calls.push(options)
      return assemble(options)
    },
    localAgentAsk: async (sessionId, options) => {
      localCalls.push({ sessionId, options })
      return localAsk(sessionId, options)
    },
  }
  installFacade(rt)
  return {
    rt,
    calls,
    localCalls,
    tagged,
    setAssemble: fn => { assemble = fn },
    setLocalAsk: fn => { localAsk = fn },
  }
}

test('memory review calls follow the configured model and choose effort by purpose', async () => {
  for (const [purpose, effort] of [
    ['summary', 'low'],
    ['ask', 'low'],
    ['extract', 'low'],
    ['select', 'off'],
    ['expand', 'off'],
    ['dream', 'high'],
    ['learning', 'high'],
  ]) {
    const { rt, calls } = fakeFacade({ prefs: { memoryReviewModel: 'other/configured' } })
    const reply = await rt.botShot(
      { id: 'b1', desired: 'deepseek/own' },
      'system',
      'prompt',
      { sessionId: 'chat:b1', kind: 'memory', purpose, cacheKey: `mem-engine:${purpose}:bot:b1` },
    )
    assert.equal(reply, 'done')
    assert.equal(calls.length, 1, purpose)
    assert.equal(calls[0].provider, 'other', purpose)
    assert.equal(calls[0].model, 'configured', purpose)
    assert.equal(calls[0].reasoningEffort, effort, purpose)
    const activity = rt.modelActivity.memory
    assert.equal(activity.model, 'other/configured', purpose)
    assert.equal(activity.effort, effort, purpose)
    assert.equal(activity.purpose, purpose, purpose)
    assert.equal(activity.status, 'ok', purpose)
    assert.equal(activity.count, 1, purpose)
    assert.equal(activity.tokens, 10, purpose)
    assert.equal(activity.fallbacks, 0, purpose)
  }

  // An explicit supported level overrides the purpose default; an unsupported one
  // falls back to the chosen level and is accounted as a fallback.
  let fake = fakeFacade({ prefs: { memoryReviewModel: 'other/configured', memoryReviewEffort: 'high' } })
  await fake.rt.botShot({ id: 'b1' }, 's', 'p', { purpose: 'summary' })
  assert.equal(fake.calls[0].reasoningEffort, 'high')
  assert.equal(fake.rt.modelActivity.memory.fallbacks, 0)

  fake = fakeFacade({ prefs: { memoryReviewModel: 'other/configured', memoryReviewEffort: 'max' } })
  await fake.rt.botShot({ id: 'b1' }, 's', 'p', { purpose: 'summary' })
  assert.equal(fake.calls[0].reasoningEffort, 'low')
  assert.equal(fake.rt.modelActivity.memory.fallbacks, 1, 'an adjusted effort is accounted as a fallback')

  fake = fakeFacade({ desired: 'deepseek/own', fallback: 'deepseek/fallback' })
  fake.setAssemble(async () => { throw new Error('down') })
  await assert.rejects(fake.rt.botShot({ id: 'b1' }, 's', 'p', { purpose: 'dream' }), /down/)
  assert.equal(fake.rt.modelActivity.memory.fallbacks, 1)
})

test('auxiliary cache keys include the effective model, effort and purpose', async () => {
  const prefs = { memoryReviewModel: 'other/configured' }
  const { rt, calls } = fakeFacade({ prefs })
  const tag = { sessionId: 'chat:b1', kind: 'memory', purpose: 'summary', cacheKey: 'mem-engine:summary:bot:b1' }
  await rt.botShot({ id: 'b1' }, 's', 'p', tag)
  await rt.botShot({ id: 'b1' }, 's', 'p', tag)
  assert.equal(calls[0].sessionId, calls[1].sessionId)
  assert.equal(calls[0].sessionId, stableCacheKey(tag.cacheKey, 'other', 'configured', 'low', 'summary'))

  prefs.memoryReviewEffort = 'high'
  await rt.botShot({ id: 'b1' }, 's', 'p', tag)
  assert.equal(calls[2].reasoningEffort, 'high')
  assert.notEqual(calls[2].sessionId, calls[0].sessionId)
  assert.equal(calls[2].sessionId, stableCacheKey(tag.cacheKey, 'other', 'configured', 'high', 'summary'))

  prefs.memoryReviewModel = 'other/pro'
  await rt.botShot({ id: 'b1' }, 's', 'p', tag)
  assert.notEqual(calls[3].sessionId, calls[2].sessionId)
  assert.equal(calls[3].sessionId, stableCacheKey(tag.cacheKey, 'other', 'pro', 'high', 'summary'))

  await rt.botShot({ id: 'b1' }, 's', 'p', { ...tag, purpose: 'ask' })
  assert.notEqual(calls[4].sessionId, calls[3].sessionId)
  assert.equal(calls[4].sessionId, stableCacheKey(tag.cacheKey, 'other', 'pro', 'high', 'ask'))
})

test('local agents stay isolated from preference routing and remote effort', async () => {
  let fake = fakeFacade({ prefs: { memoryReviewModel: 'other/configured' } })
  const reply = await fake.rt.botShot(
    { id: 'local-bot', desired: 'local/main' },
    'system',
    'prompt',
    { sessionId: 'chat:local-bot', kind: 'memory', purpose: 'summary', cacheKey: 'mem-panel:local-bot' },
  )
  assert.equal(reply, 'local answer')
  assert.equal(fake.calls.length, 0)
  assert.equal(fake.localCalls.length, 1)
  assert.equal(fake.localCalls[0].sessionId, 'chat:local-bot')
  assert.equal(fake.localCalls[0].options.route, 'local')
  assert.equal(fake.localCalls[0].options.model, 'main')
  assert.equal(Object.hasOwn(fake.localCalls[0].options, 'reasoningEffort'), false)
  assert.equal(fake.rt.modelActivity.memory.model, 'local/main')
  assert.equal(fake.rt.modelActivity.memory.effort, undefined)
  assert.equal(fake.rt.modelActivity.memory.status, 'ok')

  // A local preference never redirects a non-local Bot's memory calls.
  fake = fakeFacade({ prefs: { memoryReviewModel: 'local/other' }, desired: 'deepseek/own' })
  await fake.rt.botShot({ id: 'b1' }, 's', 'p', { purpose: 'summary' })
  assert.equal(fake.localCalls.length, 0)
  assert.equal(fake.calls.length, 1)
  assert.equal(fake.calls[0].provider, 'deepseek')
  assert.equal(fake.calls[0].model, 'own')

  fake = fakeFacade({ desired: 'local/main' })
  fake.setLocalAsk(async () => { throw Object.assign(new Error('slow'), { name: 'TimeoutError' }) })
  await assert.rejects(fake.rt.botShot({ id: 'local-bot' }, 's', 'p', { purpose: 'ask' }), /slow/)
  assert.equal(fake.rt.modelActivity.memory.status, 'timeout')
  assert.equal(fake.rt.modelActivity.memory.timeouts, 1)
  assert.equal(fake.rt.modelActivity.memory.failures, 0)
})

test('routing failures fall back only when the route is not pinned, and accounting keeps the raw usage', async () => {
  let fake = fakeFacade()
  fake.setAssemble(async options => {
    if (options.model === 'own') throw new Error('provider down')
    return {
      usage: { inputTokens: 4, outputTokens: 6, cacheReadTokens: 1 },
      finish: { kind: 'stop' },
      blocks: () => [{ type: 'text', text: 'recovered' }],
    }
  })
  const reply = await fake.rt.botShot({ id: 'b1' }, 's', 'p', { purpose: 'extract' })
  assert.equal(reply, 'recovered')
  assert.deepEqual(fake.calls.map(call => call.model), ['own', 'fallback'])
  assert.equal(fake.rt.modelActivity.memory.model, 'deepseek/fallback')
  assert.equal(fake.rt.modelActivity.memory.purpose, 'extract')
  assert.equal(fake.rt.modelActivity.memory.effort, 'low')
  assert.equal(fake.rt.modelActivity.memory.status, 'ok')
  assert.equal(fake.rt.modelActivity.memory.count, 2)
  assert.equal(fake.rt.modelActivity.memory.failures, 1)
  assert.equal(fake.rt.modelActivity.memory.tokens, 11)

  // A configured review model is pinned: its failure is surfaced, not traded
  // for the Bot's own/default model.
  fake = fakeFacade({ prefs: { memoryReviewModel: 'deepseek/configured' } })
  fake.setAssemble(async () => { throw new Error('configured down') })
  await assert.rejects(fake.rt.botShot({ id: 'b1' }, 's', 'p', { purpose: 'summary' }), /configured down/)
  assert.deepEqual(fake.calls.map(call => call.model), ['configured'])
  assert.equal(fake.rt.modelActivity.memory.status, 'failed')
  assert.equal(fake.rt.modelActivity.memory.failures, 1)
  assert.equal(fake.rt.modelActivity.memory.count, 1)

  // An explicit review route wins over the preference for host-pinned callers.
  fake = fakeFacade({ prefs: { memoryReviewModel: 'deepseek/configured' } })
  await fake.rt.botShot({ id: 'b1' }, 's', 'p', { purpose: 'summary' }, { reviewRoute: { provider: 'pinned', model: 'explicit' } })
  assert.equal(fake.calls[0].provider, 'pinned')
  assert.equal(fake.calls[0].model, 'explicit')
})

test('timeouts and cancellations are distinguished in model activity', async () => {
  let fake = fakeFacade()
  const controller = new AbortController()
  fake.setAssemble(async () => {
    controller.abort(new DOMException('timed out', 'TimeoutError'))
    return { usage: { totalTokens: 3 }, finish: { kind: 'stop' }, blocks: () => [{ type: 'text', text: 'ignored' }] }
  })
  await assert.rejects(fake.rt.botShot({ id: 'b1' }, 's', 'p', { purpose: 'ask' }, { signal: controller.signal }), error => error.name === 'TimeoutError')
  assert.equal(fake.rt.modelActivity.memory.status, 'timeout')
  assert.equal(fake.rt.modelActivity.memory.timeouts, 1)
  assert.equal(fake.rt.modelActivity.memory.tokens, 3)

  fake = fakeFacade({ config: { memoryModelTimeoutMs: 5 }, prefs: { memoryReviewModel: 'deepseek/configured' } })
  fake.setAssemble(async () => {
    await new Promise(resolve => setTimeout(resolve, 25))
    return { usage: { totalTokens: 2 }, finish: { kind: 'aborted' }, blocks: () => [] }
  })
  await assert.rejects(fake.rt.botShot({ id: 'b1' }, 's', 'p', { purpose: 'ask' }), /did not answer/)
  assert.equal(fake.rt.modelActivity.memory.status, 'timeout')
  assert.equal(fake.rt.modelActivity.memory.timeouts, 1)

  fake = fakeFacade()
  const cancelled = new AbortController()
  fake.setAssemble(async () => {
    cancelled.abort(new Error('stopped'))
    return { usage: { totalTokens: 1 }, finish: { kind: 'aborted' }, blocks: () => [] }
  })
  await assert.rejects(fake.rt.botShot({ id: 'b1' }, 's', 'p', { purpose: 'ask' }, { signal: cancelled.signal }), /stopped/)
  assert.equal(fake.rt.modelActivity.memory.status, 'cancelled')
  assert.equal(fake.rt.modelActivity.memory.timeouts, 0)
})

test('effective auto-dream preference stays independent without widening old disabled reviews', () => {
  for (const [config, prefs, expected] of [
    [{}, {}, true],
    [{}, { memoryReview: false }, false],
    [{}, { memoryReview: false, autoDreamEnabled: true }, true],
    [{}, { memoryReview: false, autoDreamEnabled: false }, false],
    [{}, { autoDreamEnabled: false }, false],
    [{}, { autoDreamEnabled: true }, true],
    [{ memoryReview: false }, { autoDreamEnabled: true }, false],
    [{ memoryReview: false, autoDreamEnabled: false }, { autoDreamEnabled: true }, false],
    [{ autoDreamEnabled: false }, { memoryReview: false, autoDreamEnabled: true }, false],
    [{ autoDreamEnabled: true }, { memoryReview: false }, false],
    [{ autoDreamEnabled: true }, {}, true],
  ]) {
    const { rt } = fakeFacade({ config, prefs })
    assert.equal(rt.autoDreamEnabled(), expected, JSON.stringify({ config, prefs }))
    assert.equal(rt.memoryReviewEnabled(), config.memoryReview !== false && prefs.memoryReview !== false)
  }
  const { rt } = fakeFacade({ config: { memory: false } })
  assert.equal(rt.memoryEnabled, false)
  assert.equal(rt.autoDreamEnabled(), false)
})

function fakeHistory() {
  const events = [{ id: 10, sessionId: 's1', seq: 1, kind: 'user', text: 'Remember release checks.' }]
  return {
    getConversationTurnsSince: async () => [],
    getRecentScopeEvents: async () => events,
    getCompactionsSince: async () => [],
    getActivitySince: async () => ({ touchedSessions: 1, touchedTurns: 1, touchedCompactions: 1, maxEventId: 10 }),
    searchHistory: async () => [],
    getEventsAround: async () => [],
    getSessionShadowCutoff: async () => 0,
    getScopeStats: async () => ({ sessions: 1, events: 1 }),
    getSessionMaxEventId: async () => 10,
  }
}

test('bundled engine follows a live isAutoDreamEnabled callback and keeps allowDream boundaries', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bots-memory-model-routing-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const scope = { scopeKey: 'bot:m1', label: 'Chief', readonly: false }
  let live = false
  const dreams = []
  const host = createMemoryEngine({ extractDebounceMs: 0 }).createHost({
    hostId: 'test-host',
    dataDir: root,
    extractDebounceMs: 0,
    dreamMinHours: 0,
    dreamMinSessions: 1,
    dreamMinTurns: 1,
    dreamMinCompactions: 1,
    autoDreamEnabled: true,
    isAutoDreamEnabled: () => live,
    history: fakeHistory(),
    resolveContext: async () => ({ writeScope: scope, readScopes: [scope], allowExtract: false, allowDream: true }),
    complete: async ({ purpose }) => {
      assert.equal(purpose, 'dream')
      return {
        reply: JSON.stringify({
          operations: [{
            action: 'upsert',
            file: 'project_release.md',
            name: 'Release',
            description: 'Release checks',
            type: 'project',
            content: 'Run release checks.',
          }],
          summary: 'Dreamed.',
        }),
      }
    },
    guards: { onDreamComplete: event => { dreams.push(event) } },
  })
  t.after(async () => { await host.dispose?.() })

  const off = await host.onTurnEnd({ sessionId: 'm1', turn: 1 })
  assert.equal(off.skipped, true)
  assert.equal(off.reason, 'readonly_or_disabled')
  assert.equal(dreams.length, 0)

  live = true
  const on = await host.onTurnEnd({ sessionId: 'm1', turn: 2 })
  assert.equal(on.dream?.ran, true)
  assert.equal(dreams.length, 1)

  // A legacy adapter that never declared allowDream cannot start dreaming when
  // automatic extraction is off, even though its autoDreamEnabled is true.
  let legacyCalls = 0
  const legacy = createMemoryEngine({ extractDebounceMs: 0 }).createHost({
    hostId: 'test-host-legacy',
    dataDir: root,
    extractDebounceMs: 0,
    dreamMinHours: 0,
    dreamMinSessions: 1,
    dreamMinTurns: 1,
    dreamMinCompactions: 1,
    autoDreamEnabled: true,
    history: fakeHistory(),
    resolveContext: async () => ({ writeScope: scope, readScopes: [scope], allowExtract: false }),
    complete: async () => { legacyCalls += 1; return { reply: '{}' } },
  })
  t.after(async () => { await legacy.dispose?.() })
  const denied = await legacy.onTurnEnd({ sessionId: 'm1', turn: 3 })
  assert.equal(denied.skipped, true)
  assert.equal(denied.reason, 'readonly_or_disabled')
  assert.equal(legacyCalls, 0)

  // A legacy boolean false keeps dreaming off even if a callback says otherwise.
  let blockedCalls = 0
  const blocked = createMemoryEngine({ extractDebounceMs: 0 }).createHost({
    hostId: 'test-host-blocked',
    dataDir: root,
    extractDebounceMs: 0,
    dreamMinHours: 0,
    dreamMinSessions: 1,
    dreamMinTurns: 1,
    dreamMinCompactions: 1,
    autoDreamEnabled: false,
    isAutoDreamEnabled: () => true,
    history: fakeHistory(),
    resolveContext: async () => ({ writeScope: scope, readScopes: [scope], allowExtract: false, allowDream: true }),
    complete: async () => { blockedCalls += 1; return { reply: '{}' } },
  })
  t.after(async () => { await blocked.dispose?.() })
  const stillBlocked = await blocked.onTurnEnd({ sessionId: 'm1', turn: 4 })
  assert.equal(stillBlocked.skipped, true)
  assert.equal(stillBlocked.reason, 'readonly_or_disabled')
  assert.equal(blockedCalls, 0)
})
