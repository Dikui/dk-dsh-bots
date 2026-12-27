// Bots run on DSH's own models: the host entry mounts no registry, no provider document
// and no key, and nothing Bot-side writes the DSH profile.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm'
import { installBotModelServices } from '../src/host/bot-model-services.js'
import { install as installModels } from '../src/host/models.js'
import { install as installProviders } from '../src/host/providers.js'
import { decodeSelection, encodeSelection } from '../src/host/bot-model-routes.js'

// A synthetic host that records every write a Bot could make to DSH: the model
// registry, its model list, the profile default and the settings store.
export function fixture(t, { home = mkdtempSync(join(tmpdir(), 'bot-model-test-')) } = {}) {
  const host = new Context()
  const native = new LlmRuntime(host)
  const records = new Map()
  const nativeWrites = []
  const adapters = []
  const registerAdapter = native.registerAdapter.bind(native)
  native.registerAdapter = (providers, adapter) => {
    adapters.push(...providers)
    return registerAdapter(providers, adapter)
  }
  const controller = { prompt: () => 'native', selectModel: () => nativeWrites.push('model'), agents: { resolveAgent: () => 'native' } }
  host.provide('sessionController', controller)
  host.provide('credentials', {
    readRecord: async key => records.get(key),
    describeRecord: async key => ({ configured: records.has(key), kind: records.get(key)?.kind, writable: true }),
    modifyRecord: async () => nativeWrites.push('credentials'),
    deleteRecord: async () => nativeWrites.push('credentials'),
    resolve: async () => ({ value: 'native' }),
    set: async () => nativeWrites.push('credentials'),
  })
  host.provide('settings', { mutate: async () => nativeWrites.push('settings'), describe: () => [] })
  host.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'native', model: 'native', reasoningEffort: 'high' }),
    saveSelection: async () => nativeWrites.push('default'),
  })
  const rt = {
    home,
    ctx: host,
    isolatedHost: true,
    state: { bots: {}, rooms: {}, prefs: {} },
    hasLoaded: () => false,
    isTeamSession: id => id === 'owned',
    agentOf: id => (id === 'owned' ? { id } : undefined),
    save: async () => {},
  }
  t.after(async () => {
    await host.fiber.dispose()
    if (home.startsWith(join(tmpdir(), 'bot-model-test-'))) rmSync(home, { recursive: true, force: true })
  })
  installBotModelServices(rt)
  installModels(rt)
  installProviders(rt)
  rt.finishBotModelServices()
  return { rt, native, controller, nativeWrites, adapters, records }
}

test('the Bot host mounts no private API providers or key store', (t) => {
  const { rt, native } = fixture(t)
  const { llm } = rt.botModelServices
  // Listings are DSH's own registry, and `stream`/`registerAdapter` are DSH's calls:
  // no second registry answers for a DSH provider, and nothing is registered on DSH.
  assert.equal(rt.botModelServices.native, true)
  assert.deepEqual(llm.listProviders(), native.listProviders())
  assert.equal(rt.ctx.get('llm'), llm)
  assert.equal(native.listProviders().length, 0)
  assert.deepEqual(native.listProviders(), [])
  assert.deepEqual(native.listConfigurableProviders(), [])
  // Nothing Bot-side is stored where a private registry used to keep it.
  assert.equal(existsSync(join(rt.home, 'model-providers.json')), false)
  // Plain DSH models stay unprefixed in the Session, while local-* routes keep the
  // reserved prefix; legacy dk-bots:* records still decode cleanly.
  const route = { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }
  assert.deepEqual(encodeSelection(route), route)
  assert.equal(encodeSelection(route).provider, 'deepseek')
  assert.deepEqual(decodeSelection({ provider: 'dk-bots:deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }), route)
  const localRoute = { provider: 'local-codex-cli', model: 'default' }
  assert.equal(encodeSelection(localRoute).provider, 'dk-bots:local-codex-cli')
  assert.deepEqual(decodeSelection(encodeSelection(localRoute)), localRoute)
})

test('the DSH default model is read-only for Bots and every Bot-side write to it is refused', async (t) => {
  const { rt, native, nativeWrites } = fixture(t)
  const { agentDefaultModel } = rt.botModelServices
  // Reading follows DSH, which is what a Bot with no default of its own starts on.
  assert.deepEqual(agentDefaultModel.currentSelection(), { provider: 'native', model: 'native', reasoningEffort: 'high' })
  await assert.rejects(agentDefaultModel.saveSelection({ provider: 'deepseek', model: 'deepseek-chat' }), { code: 'bot/refused' })
  // DSH's own service is untouched: the same read, and the same write path.
  assert.deepEqual(native.ctx.get('agentDefaultModel').currentSelection(), { provider: 'native', model: 'native', reasoningEffort: 'high' })
  await native.ctx.get('agentDefaultModel').saveSelection({ provider: 'native', model: 'native' })
  assert.deepEqual(nativeWrites, ['default'])
})

test('a Bot turn streams through DSH\'s own model list', async t => {
  const { rt, native } = fixture(t)
  const dispatches = []
  class Mock extends LlmAdapter {
    providerInfo(id) { return { id, name: id } }
    async listModels(provider) { return [{ provider, id: 'example', name: 'example' }] }
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 8192 } } }
    async *stream(options) { dispatches.push(options.provider); yield { type: 'finish', reason: { kind: 'stop' } } }
  }
  native.registerAdapter(['mock'], new Mock())
  const run = async (sessionId, provider) => {
    const chunks = await Array.fromAsync(native.stream({ sessionId, provider, model: 'example', messages: [] }))
    return chunks.at(-1)?.reason?.kind
  }
  // One registry serves both: an owned Bot Session reaches DSH's provider with an
  // unprefixed route (and still decodes legacy dk-bots:*), while an unowned session
  // never touches dk-bots:* routes.
  assert.equal(await run('owned', 'mock'), 'stop')
  assert.equal(await run('owned', 'dk-bots:mock'), 'stop')
  assert.equal(await run('native', 'dk-bots:mock'), 'error')
  assert.deepEqual((await rt.catalog()).map(entry => entry.ref), ['mock/example'])
  let route
  rt.resolveAgent = async () => ({ model: { select: selected => { route = selected } } })
  await rt.selectSessionModel('owned', { provider: 'mock', model: 'example' })
  assert.equal(route.provider, 'mock')
  assert.equal(await run('owned', route.provider), 'stop')
  assert.equal(await run('native', 'mock'), 'stop')
  assert.deepEqual(dispatches, ['mock', 'mock', 'mock', 'mock'])
})

test('Bot history uses DSH 0.4 events without changing the host controller', async (t) => {
  const { rt, controller } = fixture(t)
  const request = { address: { kind: 'session', sessionId: 'owned' }, beforeSeq: 12, maxMessages: 5 }
  const signal = new AbortController().signal
  const page = { records: [{ event: { seq: 11 } }], hasMore: true }
  controller.events = async function (input, abort) {
    assert.equal(this.prompt, controller.prompt)
    assert.equal(input, request)
    assert.equal(abort, signal)
    return page
  }
  assert.equal(await rt.ctx.sessionController.events(request, signal), page)
  assert.equal(controller.page, undefined)
})

test('a Bot provider operation never modifies DSH', async (t) => {
  const { rt, nativeWrites, controller } = fixture(t)
  rt.ctx.sessionController.prompt = () => 'private'
  assert.equal(controller.prompt(), 'native')
  assert.equal(rt.ctx.sessionController.agents, undefined)
  assert.equal(rt.defaultRef(), 'native/native')
  rt.state.prefs.defaultBotModel = 'team/chat'
  assert.equal(rt.defaultRef(), 'team/chat')
  await assert.rejects(rt.ctx.get('settings').mutate('llm-pi-ai', []), { code: 'bot/refused' })
  await assert.rejects(rt.ctx.get('credentials').set('EXAMPLE', 'dummy'), { code: 'bot/refused' })
  await assert.rejects(rt.selectSessionModel('owned', { provider: 'native', model: 'native' }), /without changing native settings/)
  assert.deepEqual(nativeWrites, [])
})

test('a Local Agent Bot keeps a Bot-private registry: its CLI route is never on DSH\'s list', async (t) => {
  const { rt, native } = fixture(t)
  const dispatched = []
  class CliMock extends LlmAdapter {
    providerInfo(id) { return { id, name: id } }
    async listModels(provider) { return [{ provider, id: 'cli-model', name: 'cli-model' }] }
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 1000 } } }
    async *stream(options) { dispatched.push(options.provider); yield { type: 'finish', reason: { kind: 'stop' } } }
  }
  // The Local Agents registry is Bot-private: the adapter registers there, not on DSH.
  const cli = rt.botModelServices.cliLlm
  cli.registerAdapter(['local-mock-cli'], new CliMock())
  assert.deepEqual(native.listProviders(), [])
  assert.deepEqual((await rt.catalog()).map(entry => entry.ref), ['local-mock-cli/cli-model'])
  assert.ok(cli.listProviders().some(entry => entry.id === 'local-mock-cli'))
  // A Bot Session on the reserved route reaches its CLI; a DSH Session never does.
  const run = async (sessionId, provider) => {
    const chunks = await Array.fromAsync(native.ctx.llm.stream({ sessionId, provider, model: 'cli-model', messages: [] }))
    return chunks.at(-1)?.reason
  }
  const bot = await run('owned', encodeSelection({ provider: 'local-mock-cli', model: 'cli-model' }).provider)
  assert.equal(bot?.kind, 'stop')
  // Unencoded local-* or missing providers on an owned Bot session fail closed.
  const unencodedLocal = await run('owned', 'local-mock-cli')
  assert.equal(unencodedLocal?.kind, 'error')
  assert.equal(unencodedLocal?.failure?.code, 'NO_ADAPTER')
  const badLocal = await run('owned', 'local-missing')
  assert.equal(badLocal?.kind, 'error')
  assert.equal(badLocal?.failure?.code, 'NO_ADAPTER')
  const missingProvider = await run('owned', '')
  assert.equal(missingProvider?.kind, 'error')
  assert.equal(missingProvider?.failure?.code, 'NO_ADAPTER')
  // A Session the Bot host does not own gets an error finish, and no CLI turn.
  const alien = await run('not-a-bot', 'dk-bots:local-mock-cli')
  assert.equal(alien?.kind, 'error')
  assert.equal(alien?.failure?.code, 'NO_ADAPTER')
  assert.deepEqual(dispatched, ['local-mock-cli'])
  // registration(provider) resolves private local-agent registrations cleanly.
  assert.ok(rt.botModelServices.llm.registration('local-mock-cli').adapter instanceof CliMock)
})

test('cold-start turns fail closed: load runs before ownership checks on llm/stream and agent/request', async (t) => {
  const { rt, native } = fixture(t)
  let loaded = false
  let loadCalls = 0
  let loading
  let ownershipCheckedBeforeLoad = 0
  const owned = new Set()
  const gate = Promise.withResolvers()
  rt.hasLoaded = () => loaded
  rt.load = () => loading ??= (async () => {
    loadCalls += 1
    await gate.promise
    loaded = true
    owned.add('cold-bot')
  })()
  rt.isTeamSession = (id) => {
    if (!loaded) ownershipCheckedBeforeLoad += 1
    return owned.has(id)
  }
  rt.isBotSession = (id) => {
    if (!loaded) ownershipCheckedBeforeLoad += 1
    return owned.has(id)
  }

  const seenByBotMiddleware = []
  rt.ctx.on('llm/stream', (options, next) => {
    seenByBotMiddleware.push({ sessionId: options.sessionId, provider: options.provider })
    return next()
  })

  const dispatches = []
  const resolvedConfigs = []
  class Mock extends LlmAdapter {
    providerInfo(id) { return { id, name: id } }
    async listModels(provider) { return [{ provider, id: 'example', name: 'example' }] }
    async resolveModel(provider, id) {
      resolvedConfigs.push(`${provider}/${id}`)
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 8192 }, reasoning: { efforts: [{ id: 'high', name: 'High' }] } }
    }
    async *stream(options) {
      dispatches.push([options.sessionId, options.provider, options.messages.map(m => m.source?.provider)])
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  native.registerAdapter(['mock'], new Mock())

  // Start a cold-start Bot turn (unprefixed provider) and a cold-start native turn before rt.load() resolves.
  const frozenLegacyMsg = Object.freeze({
    role: 'assistant',
    content: [{ type: 'text', text: 'earlier reply' }],
    source: Object.freeze({ kind: 'model', provider: 'dk-bots:mock', model: 'example' }),
  })
  const frozenReq = Object.freeze({
    sessionId: 'cold-bot',
    provider: 'mock',
    model: 'example',
    messages: Object.freeze([frozenLegacyMsg]),
  })
  const botStreamPromise = Array.fromAsync(native.stream(frozenReq))
  const nativeStreamPromise = Array.fromAsync(native.stream({ sessionId: 'native', provider: 'mock', model: 'example', messages: [] }))
  const reqPromise = native.ctx.waterfall('agent/request', {
    agent: { id: 'cold-bot' },
    signal: AbortSignal.timeout(5000),
  }, async () => ({ provider: 'mock', model: 'example', reasoningEffort: 'high' }))

  await Promise.resolve()
  assert.equal(loadCalls, 1)
  assert.equal(ownershipCheckedBeforeLoad, 0, 'ownership must never be checked before rt.load() finishes')
  assert.deepEqual(dispatches, [], 'nothing dispatches before rt.load() completes')

  gate.resolve()
  const [botChunks, nativeChunks, resolvedReqConfig] = await Promise.all([botStreamPromise, nativeStreamPromise, reqPromise])
  assert.equal(botChunks.at(-1)?.reason?.kind, 'stop')
  assert.equal(nativeChunks.at(-1)?.reason?.kind, 'stop')
  assert.deepEqual(resolvedReqConfig, { provider: 'mock', model: 'example', reasoningEffort: 'high' })
  assert.equal(resolvedConfigs.includes('mock/example'), true, 'agent/request resolves effort for unprefixed owned Bot routes')
  // Cold-start Bot turn routed through Bot scope middleware and decoded legacy assistant source, while native bypassed Bot scope.
  assert.deepEqual(seenByBotMiddleware, [{ sessionId: 'cold-bot', provider: 'mock' }])
  assert.deepEqual(dispatches, [
    ['cold-bot', 'mock', ['mock']],
    ['native', 'mock', []],
  ])
  assert.equal(frozenLegacyMsg.source.provider, 'dk-bots:mock', 'original frozen message stays untouched')
})

test('agent/request validates unprefixed owned Bot reasoningEffort and skips non-Bots', async (t) => {
  const { rt, native } = fixture(t)
  let loaded = true
  rt.hasLoaded = () => loaded
  rt.load = async () => { loaded = true }
  rt.isBotSession = id => id === 'owned'
  class Mock extends LlmAdapter {
    providerInfo(id) { return { id, name: id } }
    async resolveModel(provider, id) {
      return { provider, id, name: id, reasoning: { efforts: [{ id: 'low', name: 'Low' }] } }
    }
    async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } }
  }
  native.registerAdapter(['mock'], new Mock())

  await assert.rejects(
    native.ctx.waterfall('agent/request', { agent: { id: 'owned' }, signal: AbortSignal.timeout(5000) }, async () => ({
      provider: 'mock', model: 'example', reasoningEffort: 'unsupported',
    })),
    err => err?.code === 'UNSUPPORTED_REASONING_EFFORT',
  )
  // Native session is never checked against Bot resolveCallConfig by agent/request.
  const nativeConfig = await native.ctx.waterfall(
    'agent/request',
    { agent: { id: 'native' }, signal: AbortSignal.timeout(5000) },
    async () => ({ provider: 'mock', model: 'example', reasoningEffort: 'unsupported' }),
  )
  assert.deepEqual(nativeConfig, { provider: 'mock', model: 'example', reasoningEffort: 'unsupported' })
})

test('pluginInventory is exposed strictly read-only while pluginManager and mutators remain locked', async (t) => {
  const { rt, native } = fixture(t)
  assert.equal(rt.ctx.get('pluginInventory'), undefined)
  assert.equal(rt.ctx.pluginInventory, undefined)
  assert.equal(rt.ctx.get('pluginManager'), undefined)
  assert.equal(rt.ctx.get('configEditor'), undefined)
  assert.equal(rt.ctx.get('launchEnvironment'), undefined)
  assert.equal(rt.ctx.get('deepseekAccount'), undefined)
  assert.equal(rt.ctx.get('authorization'), undefined)

  const snapshot = { entries: [{ entryId: 'e1', moduleName: '@deepseek-ai/test', enabled: true, fiberPhase: 'active' }] }
  const hostInventory = {
    ctx: native.ctx,
    typertRemote: { serviceKey: 'pluginInventory' },
    [Symbol.for('cordis.original')]: { secret: true },
    list: async () => snapshot,
    mutate: () => { throw new Error('must not expose mutator') },
    install: () => { throw new Error('must not expose mutator') },
    dispose: () => { throw new Error('must not expose dispose') },
  }
  native.ctx.provide('pluginInventory', hostInventory)

  const ro = rt.ctx.get('pluginInventory')
  assert.ok(ro)
  assert.equal(rt.ctx.pluginInventory, ro)
  assert.deepEqual(await ro.list(), snapshot)
  assert.equal(ro.ctx, undefined)
  assert.equal(ro.typertRemote, undefined)
  assert.equal(ro[Symbol.for('cordis.original')], undefined)
  assert.equal(ro.mutate, undefined)
  assert.equal(ro.install, undefined)
  assert.equal(ro.dispose, undefined)
  assert.throws(() => { ro.list = () => {} }, TypeError)
  assert.throws(() => { ro.extra = 1 }, TypeError)
  assert.throws(() => { delete ro.list }, TypeError)
})

test('encodeSelection strips legacy dk-bots: from plain DSH routes and preserves native local-* providers', async (t) => {
  const { rt, native } = fixture(t)
  const nativeDispatches = []
  const cliDispatches = []
  class NativeLocalMock extends LlmAdapter {
    providerInfo(id) { return { id, name: id } }
    async listModels(provider) { return [{ provider, id: 'm1', name: 'm1' }] }
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text', 'image'], context: { contextWindow: 8192 } } }
    async *stream(options) { nativeDispatches.push(options.provider); yield { type: 'finish', reason: { kind: 'stop' } } }
  }
  class CliMock extends LlmAdapter {
    providerInfo(id) { return { id, name: id } }
    async listModels(provider) { return [{ provider, id: 'cli-m1', name: 'cli-m1' }] }
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 8192 } } }
    async *stream(options) { cliDispatches.push(options.provider); yield { type: 'finish', reason: { kind: 'stop' } } }
  }
  native.registerAdapter(['deepseek', 'local-proxy'], new NativeLocalMock())
  rt.botModelServices.cliLlm.registerAdapter(['local-private-cli'], new CliMock())

  const encode = rt.botModelServices.encodeSelection
  assert.deepEqual(encode({ provider: 'dk-bots:deepseek', model: 'm1' }), { provider: 'deepseek', model: 'm1' })
  assert.deepEqual(encode({ provider: 'local-proxy', model: 'm1' }), { provider: 'local-proxy', model: 'm1' })
  assert.deepEqual(encode({ provider: 'dk-bots:local-proxy', model: 'm1' }), { provider: 'local-proxy', model: 'm1' })
  assert.deepEqual(encode({ provider: 'local-private-cli', model: 'cli-m1' }), { provider: 'dk-bots:local-private-cli', model: 'cli-m1' })
  assert.deepEqual(encode({ provider: 'dk-bots:local-private-cli', model: 'cli-m1' }), { provider: 'dk-bots:local-private-cli', model: 'cli-m1' })

  const run = async (sessionId, provider, model = 'm1') => {
    const chunks = await Array.fromAsync(native.stream({ sessionId, provider, model, messages: [] }))
    return chunks.at(-1)?.reason
  }
  // Native local-proxy streams unprefixed through DSH while cliLlm local-private-cli stays fail-closed.
  assert.equal((await run('owned', 'local-proxy')).kind, 'stop')
  assert.equal((await run('owned', 'dk-bots:local-proxy')).kind, 'stop')
  assert.equal((await run('owned', 'local-private-cli', 'cli-m1')).kind, 'error')
  assert.equal((await run('owned', 'local-private-cli', 'cli-m1')).failure?.code, 'NO_ADAPTER')
  assert.equal((await run('owned', 'dk-bots:local-private-cli', 'cli-m1')).kind, 'stop')
  assert.equal((await run('owned', 'local-missing')).kind, 'error')
  assert.equal((await run('owned', 'local-missing')).failure?.code, 'NO_ADAPTER')
  assert.deepEqual(nativeDispatches, ['local-proxy', 'local-proxy'])
  assert.deepEqual(cliDispatches, ['local-private-cli'])

  // Worker sessions may stream native local-proxy (unprefixed), but not cliLlm or missing local-* routes.
  rt.workerOf = id => (id === 'session-dk-worker-1' ? { id: 'w1' } : undefined)
  assert.equal((await run('session-dk-worker-1', 'local-proxy')).kind, 'stop')
  assert.equal((await run('session-dk-worker-1', 'local-private-cli', 'cli-m1')).kind, 'error')
  assert.equal((await run('session-dk-worker-1', 'dk-bots:local-private-cli', 'cli-m1')).kind, 'error')
  assert.equal((await run('session-dk-worker-1', 'local-missing')).kind, 'error')
  assert.equal((await run('session-dk-worker-1', 'dk-bots:local-missing')).kind, 'error')

  // Unowned native sessions always fail closed on dk-bots:* routes.
  assert.equal((await run('not-a-bot', 'dk-bots:local-proxy')).kind, 'error')
  assert.equal((await run('not-a-bot', 'dk-bots:local-missing')).kind, 'error')

  // When both cliLlm and native register the same local-* id, cliLlm wins and stays prefixed.
  native.registerAdapter(['local-dual'], new NativeLocalMock())
  rt.botModelServices.cliLlm.registerAdapter(['local-dual'], new CliMock())
  assert.deepEqual(encode({ provider: 'local-dual', model: 'cli-m1' }), { provider: 'dk-bots:local-dual', model: 'cli-m1' })
  assert.equal((await run('owned', 'local-dual', 'cli-m1')).kind, 'error')
  assert.equal((await run('owned', 'dk-bots:local-dual', 'cli-m1')).kind, 'stop')
})
