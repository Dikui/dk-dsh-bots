// Bots run on DSH's own models: the host entry mounts no registry, no provider document
// and no key, and nothing Bot-side writes the DSH profile.
import { createHash } from 'node:crypto'
import { install as installSpeech } from '../src/host/deepseek-services.js'
import { botSpeech, speechCatalog, transcribeWave, waveBytes } from '../src/client/speech.js'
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
  const { llm, agentDefaultModel } = rt.botModelServices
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
  // Every Bot model keeps the reserved prefix in the Session, while the request DSH
  // dispatches (and history carries) names DSH's own provider.
  const route = { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }
  assert.equal(encodeSelection(route).provider, 'dk-bots:deepseek')
  assert.deepEqual(decodeSelection(encodeSelection(route)), route)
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
  // One registry serves both: a Bot Session reaches the provider through it, and so
  // does a DSH Session, because the Bot host registered nothing of its own.
  assert.equal(await run('owned', 'mock'), 'error')
  assert.equal(await run('native', 'dk-bots:mock'), 'error')
  assert.deepEqual((await rt.catalog()).map(entry => entry.ref), ['mock/example'])
  let route
  rt.resolveAgent = async () => ({ model: { select: selected => { route = selected } } })
  await rt.selectSessionModel('owned', { provider: 'mock', model: 'example' })
  assert.equal(route.provider, 'dk-bots:mock')
  assert.equal(await run('owned', route.provider), 'stop')
  assert.equal(await run('native', 'mock'), 'stop')
  assert.deepEqual(dispatches, ['mock', 'mock'])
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
  // A Session the Bot host does not own gets an error finish, and no CLI turn.
  const alien = await run('not-a-bot', 'dk-bots:local-mock-cli')
  assert.equal(alien?.kind, 'error')
  assert.equal(alien?.failure?.code, 'NO_ADAPTER')
  assert.deepEqual(dispatched, ['local-mock-cli'])
})

test('voice recognition requires explicit Bot consent and never uses native speech or its key', async t => {
  const { rt, records } = fixture(t)
  Object.assign(rt, { load: async () => {}, teamTools: [] })
  installSpeech(rt)
  const speech = botSpeech((name, payload, signal) => {
    const service = rt.botSpeechController
    if (name === 'speech-catalog') return service.catalog()
    if (name === 'speech-configure') return service.configure(payload)
    if (name === 'speech-transcribe') return service.transcribe(payload, signal)
    assert.fail(`unexpected call: ${name}`)
  })
  const fetches = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), 'https://api.deepseek.com/v1/tools/asr')
    assert.equal(new Headers(options.headers).get('authorization'), 'Bearer synthetic-private-key')
    return Response.json({ text: 'hello' })
  })
  assert.equal(await rt.botModelServices.credentials.resolve('DEEPSEEK_API_KEY'), undefined)
  const digest = createHash('sha256').update(rt.home + '\0DEEPSEEK_API_KEY').digest('hex')
  records.set('dk-dsh-bots/key-' + digest, { kind: 'api-key', key: 'synthetic-private-key' })
  const wave = waveBytes(new Float32Array(160))
  assert.equal((await speechCatalog(speech)).usable, false)
  await assert.rejects(speech.configure({ providerId: 'native' }), /recognizer/)
  await speech.configure({ providerId: 'deepseek-asr' })
  const { catalog, usable } = await speechCatalog(speech)
  assert.equal(usable, true)
  assert.equal(await transcribeWave(speech, catalog, wave), 'hello')
  await rt.deepseekEndpoint('deepseek-services-config', { asr: false })
  await assert.rejects(transcribeWave(speech, catalog, wave), /Enable dictation/)
  assert.equal(fetches.mock.callCount(), 1)
})
