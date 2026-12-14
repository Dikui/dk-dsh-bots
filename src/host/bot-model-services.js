// The native agent loop prepares calls on its own LLM registry. Use an unregistered
// session route and intercept it at the public llm/stream boundary. Actual adapters,
// discovery, credentials, and Bot middleware live in a separate Cordis context.
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import * as pi from '@deepseek-ai/dsh-llm-pi-ai'
import { replaceFileSync, writeFileFlushedSync } from './files.js'
import { splitRef } from './text.js'
import { unwrapService } from './services.js'

import { encoded, decodeSelection, encodeSelection } from './bot-model-routes.js'
const ns = 'llm-pi-ai'
const bad = message => Object.assign(new Error(message), { code: 'bot/refused' })
const digest = value => createHash('sha256').update(value).digest('hex')
const unsafe = new Set(['__proto__', 'prototype', 'constructor'])
// Never call native resolve()/set()/unset(): those references also resolve launch
// variables, including keys configured outside DSH. A record has no such fallback.
function credentialsFor(rt, host, scope) {
  const key = ref => {
    if (typeof ref !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) throw bad('Invalid Bot key reference')
    return `dk-dsh-bots/key-${digest(`${resolve(rt.home)}\0${ref}`)}`
  }
  const store = () => host.get?.('credentials')
  const writable = () => {
    const service = store()
    if (!service?.modifyRecord || !service.deleteRecord || rt.readOnly?.() !== undefined) throw bad('Bot credentials are not writable')
    return service
  }
  return {
    async resolve(ref) {
      const record = await store()?.readRecord?.(key(ref))
      if (record?.kind === 'api-key' && typeof record.key === 'string' && record.key.trim()) return { value: record.key, source: 'file' }
      return undefined
    },
    async describe(ref) {
      const info = await store()?.describeRecord?.(key(ref))
      return { configured: info?.configured === true && info.kind === 'api-key', writable: info?.writable === true, ...(info?.configured ? { source: 'file' } : {}) }
    },
    async set(ref, value) {
      if (typeof value !== 'string' || !value.trim()) throw bad('Enter a Bot API key')
      await writable().modifyRecord(key(ref), async () => ({ kind: 'api-key', key: value }))
      scope.emit('credentials/reference-updated', ref)
    },
    async unset(ref) {
      await writable().deleteRecord(key(ref))
      scope.emit('credentials/reference-updated', ref)
    },
    // pi-ai must not consult OAuth grants owned by the native registry.
    async readRecord() {},
    async listRecords() { return [] },
  }
}

function readSettings(path) {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'))
    if (!Number.isSafeInteger(data?.revision) || !data.providers || typeof data.providers !== 'object' || Array.isArray(data.providers)) throw bad('Invalid Bot provider settings')
    return data
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return { revision: 0, providers: {} }
  }
}

function profilesOf(providers) {
  for (const [id, profile] of Object.entries(providers)) {
    if (unsafe.has(id) || !/^[a-z][a-z0-9-]*$/.test(id) || !profile?.apiKeyEnv) throw bad('Every Bot provider requires its own API key reference')
  }
  return pi.Config({ providers: structuredClone(providers) }).providers.get()
}

function providerSettings(rt, scope) {
  const path = join(rt.home, 'model-providers.json')
  let data = readSettings(path)
  let profiles = profilesOf(data.providers)
  pi.apply(scope, { providers: { get: () => profiles } })
  return {
    writable: true,
    describe() {
      const user = { providers: structuredClone(data.providers) }
      return [{ ns, revision: data.revision, base: { providers: {} }, user, value: user }]
    },
    async mutate(name, ops, revision) {
      if (name !== ns || rt.readOnly?.() !== undefined) throw bad('Only Bot providers can be edited here')
      if (revision !== data.revision || readSettings(path).revision !== revision) throw Object.assign(new Error('Reload Bot providers'), { code: 'SETTINGS_CONFLICT' })
      const next = structuredClone(data)
      for (const op of ops) {
        if (op.path?.[0] !== 'providers' || op.path.length < 2 || op.path.some(k => typeof k !== 'string' || unsafe.has(k))) throw bad('Invalid Bot provider path')
        let parent = next
        for (const k of op.path.slice(0, -1)) {
          if (!Object.hasOwn(parent, k)) parent[k] = {}
          parent = parent[k]
        }
        const field = op.path.at(-1)
        if (op.op === 'unset') delete parent[field]
        else if (op.op === 'set') parent[field] = structuredClone(op.value)
        else throw bad('Invalid Bot provider operation')
      }
      const candidate = profilesOf(next.providers)
      next.revision++
      mkdirSync(rt.home, { recursive: true, mode: 0o700 })
      const temp = `${path}.${randomUUID()}.tmp`
      try {
        writeFileFlushedSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true })
        replaceFileSync(temp, path)
      } catch (error) {
        try { unlinkSync(temp) } catch {}
        throw error
      }
      data = next
      profiles = candidate
      scope.emit('loader/volatile-update')
      scope.emit('settings/document-updated', ns)
    },
  }
}

// Keep steer overrides on our own target. Even unwrapService() cannot obtain or
// patch the host controller. Bind remote methods to their original receiver.
function privateController(controller, llm) {
  if (!controller) return undefined
  // The 0.3 prompt command verifies image support after resolving file receipts.
  // Reuse that entire admission path (including duplicate checks, queue binding
  // and cancellation) with a private receiver, never a change to the host LLM.
  const native = unwrapService(controller)
  const commands = native.commands
  let prompt
  if (typeof native.prompt === 'function' && typeof commands?.prompt === 'function' && commands.ctx) {
    const metadata = {
      resolveModelInfo(provider, model) {
        return llm.resolveModelInfo(decodeSelection({ provider }).provider, model)
      },
    }
    const ctx = new Proxy(commands.ctx, {
      get: (target, key) => key === 'llm' ? metadata : Reflect.get(target, key, target),
    })
    const scopedCommands = Object.create(commands, { ctx: { value: ctx } })
    const receiver = Object.create(native, { commands: { value: scopedCommands } })
    prompt = native.prompt.bind(receiver)
  }
  return new Proxy(Object.create(null), {
    get(local, key) {
      if (Object.hasOwn(local, key)) return local[key]
      if (key === 'prompt' && prompt) return prompt
      // SessionPool otherwise patches controller.agents.resolveAgent in place.
      if (key === Symbol.for('cordis.original') || key === 'selectModel' || key === 'agents') return undefined
      const value = controller[key]
      return typeof value === 'function' ? value.bind(controller) : value
    },
  })
}

function unavailable() {
  return (async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'NO_ADAPTER', message: 'Select a model in Bots settings.' } } }
  })()
}

export function installBotModelServices(rt, host = rt.ctx) {
  const scope = new Context()
  host.effect(() => () => scope.fiber.dispose(), 'Bots: private model registry')
  const llm = new LlmRuntime(scope)
  const credentials = credentialsFor(rt, host, scope)
  scope.provide('credentials', credentials)
  scope.provide('launchEnvironment', { get: () => undefined })
  for (const name of ['fs', 'attachments']) {
    const service = host.get?.(name)
    if (service) scope.provide(name, service)
  }
  const settings = providerSettings(rt, scope)
  const agentDefaultModel = { currentSelection: () => splitRef(rt.state?.prefs?.defaultBotModel ?? rt.cachedDefault?.()) ?? { provider: 'unconfigured', model: 'unconfigured' } }
  const services = {
    llm, credentials, settings, agentDefaultModel,
    sessionController: privateController(host.sessionController, llm),
    launchEnvironment: undefined, configEditor: undefined, deepseekAccount: undefined,
    pluginManager: undefined, pluginInventory: undefined, authorization: undefined,
  }
  const privateEvents = new Set(['llm/stream', 'llm-pi-ai/request-headers', 'llm/adapters-updated', 'credentials/reference-updated', 'credentials/record-updated', 'settings/document-updated'])
  const listeners = host[Symbol.for('dk-dsh-bots.privateListeners')]
  const overrides = {
    ...services,
    get: (name, ...args) => Object.hasOwn(services, name) ? services[name] : host.get?.(name, ...args),
    on(name, ...args) {
      if (!privateEvents.has(name)) return host.on(name, ...args)
      const off = scope.on(name, ...args)
      listeners?.set(name, [...(listeners.get(name) ?? []), args[0]])
      return off
    },
  }
  rt.ctx = new Proxy(host, { get: (target, key) => Object.hasOwn(overrides, key) ? overrides[key] : Reflect.get(target, key, target) })
  rt.botModelServices = { llm, credentials, settings, encodeSelection, decodeSelection, listeners }
  rt.finishBotModelServices = () => {
    // Preserve prompt-prefix identity for immutable Session snapshots only.
    const decodedMessages = new WeakMap()
    const decodeMessage = message => {
      if (message.role !== 'assistant' || !encoded(message.source?.provider)) return message
      if (!Object.isFrozen(message) || !Object.isFrozen(message.source)) return { ...message, source: decodeSelection(message.source) }
      if (!decodedMessages.has(message)) decodedMessages.set(message, Object.freeze({ ...message, source: Object.freeze(decodeSelection(message.source)) }))
      return decodedMessages.get(message)
    }
    // Native prepareCall sees no Bot adapters. Validate explicit effort before
    // the host commits user input, so the existing one-shot replay can repair it.
    host.on('agent/request', async ({ agent, signal }, next) => {
      const config = await next()
      if (encoded(config?.provider) && config.reasoningEffort !== undefined && rt.isBotSession?.(agent?.id)) {
        await llm.resolveCallConfig(decodeSelection(config), signal)
      }
      return config
    })
    host.on('llm/stream', (options, next) => {
      const id = options?.sessionId
      const owned = rt.isTeamSession?.(id) || rt.agentOf?.(id) !== undefined
      if (!owned) return encoded(options?.provider) ? unavailable() : next()
      if (!encoded(options?.provider)) return unavailable()
      const request = decodeSelection(options)
      // Assistant replay metadata also carries the durable namespaced provider.
      if (Array.isArray(request.messages)) request.messages = request.messages.map(decodeMessage)
      return llm.stream(request)
    }, { prepend: true })
  }
}
