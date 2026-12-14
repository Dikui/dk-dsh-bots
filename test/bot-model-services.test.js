// Fork isolation contract: shared agent loop, private model registry and settings.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { installBotModelServices } from '../src/host/bot-model-services.js'
import { install as installProviders } from '../src/host/providers.js'
import { install as installModels } from '../src/host/models.js'
import { install as installEngine } from '../src/host/engine-settings.js'
import { install as installSpeech } from '../src/host/deepseek-services.js'
import { botSpeech, speechCatalog, transcribeWave, waveBytes } from '../src/client/speech.js'

// Only opaque credential records are supported by this synthetic host. Direct
// key APIs would expose a different implementation and must never be called.
function fixture(t, { home = mkdtempSync(join(tmpdir(), 'bot-model-test-')), records = new Map() } = {}) {
  const host = new Context()
  const native = new LlmRuntime(host)
  const nativeWrites = []
  const controller = { prompt: () => 'native', selectModel: () => nativeWrites.push('model'), agents: { resolveAgent: () => 'native' } }
  host.provide('sessionController', controller)
  host.provide('credentials', {
    readRecord: async key => records.get(key),
    describeRecord: async key => ({ configured: records.has(key), kind: records.get(key)?.kind, writable: true }),
    modifyRecord: async (key, change) => records.set(key, await change(records.get(key))),
    deleteRecord: async key => records.delete(key),
    resolve: async () => ({ value: 'native' }),
    set: async () => nativeWrites.push('credentials'),
  })
  host.provide('settings', { mutate: async () => nativeWrites.push('settings') })
  host.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'native', model: 'native' }) })
  const rt = { home, ctx: host, state: { bots: {}, rooms: {}, prefs: {} }, hasLoaded: () => false, isTeamSession: id => id === 'owned', save: async () => {} }
  t.after(async () => {
    await host.fiber.dispose()
    if (home.startsWith(join(tmpdir(), 'bot-model-test-'))) rmSync(home, { recursive: true, force: true })
  })
  installBotModelServices(rt)
  installModels(rt)
  installProviders(rt)
  installEngine(rt)
  rt.finishBotModelServices()
  return { rt, home, records, native, controller, nativeWrites }
}

test('adding and removing a Bot key neither changes native providers nor inherits ambient credentials', async t => {
  const env = fixture(t)
  const { rt, native, home, records, nativeWrites } = env
  const { llm, credentials } = rt.botModelServices
  assert.equal(await credentials.resolve('DEEPSEEK_API_KEY'), undefined)
  await rt.addProvider({ provider: 'deepseek', key: 'synthetic-bot-value' })
  assert.ok((await llm.listModels('deepseek')).length > 0)
  assert.equal(records.size, 1)
  assert.match([...records.keys()][0], /^dk-dsh-bots\/key-[a-f0-9]+$/)
  assert.equal(readFileSync(join(home, 'model-providers.json'), 'utf8').includes('synthetic-bot-value'), false)
  assert.deepEqual(native.listProviders(), [])
  assert.deepEqual(native.listConfigurableProviders(), [])
  const reloaded = fixture(t, env).rt
  assert.ok((await reloaded.ctx.llm.listModels('deepseek')).length > 0)
  await reloaded.clearProviderKey('deepseek')
  assert.deepEqual(await llm.listModels('deepseek'), [])
  assert.deepEqual(nativeWrites, [])
})

test('Bot model selection and controller overrides cannot write the shared profile', async t => {
  const { rt, nativeWrites, controller } = fixture(t)
  rt.ctx.sessionController.prompt = () => 'private'
  assert.equal(rt.ctx.sessionController.prompt(), 'private')
  assert.equal(controller.prompt(), 'native')
  assert.equal(rt.ctx.sessionController[Symbol.for('cordis.original')], undefined)
  assert.equal(rt.ctx.sessionController.agents, undefined)
  assert.equal(rt.ctx.get('deepseekAccount'), undefined)
  assert.equal(rt.defaultRef(), undefined)
  await assert.rejects(rt.engineEndpoint('settings-mutate', { ns: 'llm-pi-ai', ops: [] }), /Native profile/)
  await assert.rejects(rt.selectSessionModel('owned', { provider: 'native', model: 'native' }), /without changing native settings/)
  assert.deepEqual(nativeWrites, [])
})

test('only owned, namespaced agent requests reach Bot adapters, including when provider names collide', async t => {
  const { rt, native } = fixture(t)
  const dispatches = []
  class Mock extends LlmAdapter {
    constructor(name) { super(); this.name = name }
    providerInfo(id) { return { id, name: id } }
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 8192 } } }
    async *stream(options) { dispatches.push([this.name, options.provider]); yield { type: 'finish', reason: { kind: 'stop' } } }
  }
  native.registerAdapter(['mock'], new Mock('native'))
  rt.ctx.llm.registerAdapter(['mock'], new Mock('private'))
  const run = async (sessionId, provider) => {
    const chunks = await Array.fromAsync(native.stream({ sessionId, provider, model: 'example', messages: [] }))
    return chunks.at(-1)?.reason?.kind
  }
  await assert.rejects(native.prepareCall({ provider: 'dk-bots:mock', model: 'example' }), { code: 'NO_ADAPTER' })
  assert.equal(await run('native', 'mock'), 'stop')
  assert.equal(await run('owned', 'mock'), 'error')
  assert.equal(await run('native', 'dk-bots:mock'), 'error')
  assert.equal(await run('owned', 'dk-bots:mock'), 'stop')
  assert.deepEqual(dispatches, [['native', 'mock'], ['private', 'mock']])
})

test('an agent-selected Bot model streams through pi-ai to a loopback endpoint with only its private key', async t => {
  const { rt, native } = fixture(t)
  const seen = []
  const server = createServer((request, response) => {
    seen.push(request.headers.authorization === 'Bearer synthetic-private-key')
    request.resume()
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const chunk = { id: 'test', object: 'chat.completion.chunk', created: 1, model: 'mock-chat', choices: [{ index: 0, delta: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }] }
    response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections() })
  await rt.addProvider({ provider: 'sandbox', custom: true, api: 'openai-completions', baseURL: `http://127.0.0.1:${server.address().port}/v1`, models: [{ id: 'mock-chat' }], key: 'synthetic-private-key' })
  let route
  rt.resolveAgent = async () => ({ model: { select: selected => { route = selected } } })
  await rt.selectSessionModel('owned', { provider: 'sandbox', model: 'mock-chat' })
  assert.deepEqual(route, { provider: 'dk-bots:sandbox', model: 'mock-chat' })
  const chunks = await Array.fromAsync(native.stream({ ...route, sessionId: 'owned', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], signal: AbortSignal.timeout(5000) }))
  assert.deepEqual(seen, [true])
  assert.equal(chunks.at(-1)?.reason?.kind, 'stop')
})

test('voice recognition requires explicit Bot consent and never uses native speech or its key', async t => {
  const { rt } = fixture(t)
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
  await rt.addProvider({ provider: 'deepseek', key: 'synthetic-private-key' })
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
