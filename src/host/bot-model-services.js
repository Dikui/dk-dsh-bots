// DSH serves all API models. Only Local Agents and the Bot stream middleware
// live in a separate scope; they never register adapters on the host.
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { serviceOf, unwrapService } from './services.js'
import { encoded, isLocalProvider, decodeSelection, encodeSelection } from './bot-model-routes.js'

const refused = async () => { throw Object.assign(new Error('Manage models and API keys in DSH Settings.'), { code: 'bot/refused' }) }

// Speech and web search are not model calls. Keep existing opt-in auxiliary
// services working with their old Bot records, never the host model's key.
function auxiliaryKeys(rt, host) {
  const record = ref => {
    if (typeof ref !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) throw new Error('Invalid key reference')
    const digest = createHash('sha256').update(resolve(rt.home) + '\0' + ref).digest('hex')
    return 'dk-dsh-bots/key-' + digest
  }
  return {
    async describe(ref) {
      const info = await serviceOf(host, 'credentials')?.describeRecord?.(record(ref))
      return { configured: info?.kind === 'api-key' && info.configured === true, writable: false }
    },
    async resolve(ref) {
      const item = await serviceOf(host, 'credentials')?.readRecord?.(record(ref))
      if (item?.kind === 'api-key' && typeof item.key === 'string' && item.key.trim()) return { value: item.key, source: 'file' }
    },
  }
}

function modelDirectory(host, scope, cli) {
  const native = () => serviceOf(host, 'llm')
  const owns = provider => cli.listProviders().some(entry => entry.id === provider)
  const nativeOnlyLocal = provider => isLocalProvider(provider) && !owns(provider) && (native()?.listProviders?.()?.some(entry => entry.id === provider) === true)
  const isPrivateLocalRoute = provider => isLocalProvider(provider) && !nativeOnlyLocal(provider)
  const registry = provider => owns(provider) ? cli : native()
  const forwarding = new WeakSet()
  const llm = {
    listProviders: () => [...(native()?.listProviders?.() ?? []).filter(entry => !owns(entry.id)), ...cli.listProviders()],
    listConfigurableProviders: () => native()?.listConfigurableProviders?.() ?? [],
    registerAdapter: (...args) => cli.registerAdapter(...args),
    registration: provider => registry(provider)?.registration?.(provider),
    discoverModels: (...args) => native().discoverModels(...args),
    fileRequestText: ref => native().fileRequestText(ref),
    resolveCallConfig: (config, signal) => registry(config.provider).resolveCallConfig(config, signal),
    prepareCall: (config, signal) => registry(config.provider).prepareCall(config, signal),
    stream(options) {
      if (owns(options.provider) || isPrivateLocalRoute(options.provider)) return cli.stream(options)
      // Run the Bot middleware once, then use the host's normal stream (including
      // its adapter and authentication). Only this re-entry may use a plain route.
      return scope.waterfall(cli, 'llm/stream', options, () => {
        const request = { ...options }
        forwarding.add(request)
        return native()?.stream(request) ?? unavailable()
      })
    },
  }
  for (const name of ['listModels', 'isModelInCatalog', 'resolveModelInfo', 'providerRetryPolicy', 'imageRequestPricing', 'imageRequestTarget']) {
    llm[name] = (provider, ...args) => registry(provider)[name](provider, ...args)
  }
  return { llm, forwarding, isPrivateLocalRoute }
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

const PLUGIN_INVENTORY_READ_METHODS = new Set(['list', 'get', 'describe', 'snapshot', 'inspect', 'entries', 'read', 'status', 'metaOf'])

function createPluginInventoryAccessor(host) {
  const proxies = new WeakMap()
  return () => {
    const target = serviceOf(host, 'pluginInventory')
    if (target == null || typeof target !== 'object') return undefined
    let proxy = proxies.get(target)
    if (proxy !== undefined) return proxy
    const methods = new Map()
    const methodOf = (key) => {
      if (typeof key !== 'string' || !PLUGIN_INVENTORY_READ_METHODS.has(key)) return undefined
      if (methods.has(key)) return methods.get(key)
      const fn = target[key]
      if (typeof fn !== 'function') return undefined
      const bound = fn.bind(target)
      methods.set(key, bound)
      return bound
    }
    proxy = new Proxy(Object.create(null), {
      get: (_t, key) => methodOf(key),
      has: (_t, key) => methodOf(key) !== undefined,
      ownKeys: () => [...PLUGIN_INVENTORY_READ_METHODS].filter(key => typeof target[key] === 'function'),
      getOwnPropertyDescriptor: (_t, key) => {
        const value = methodOf(key)
        return value === undefined ? undefined : { configurable: true, enumerable: true, writable: false, value }
      },
      set: () => false,
      defineProperty: () => false,
      deleteProperty: () => false,
      setPrototypeOf: () => false,
    })
    proxies.set(target, proxy)
    return proxy
  }
}

// Narrowly scoped credential bridge for Bots-only OCR (`read_document`).
// Keeps `rt.ctx.credentials` isolated while permitting fallback to the host
// store strictly for `DEEPSEEK_API_KEY` (or explicit `config.ocr.keyRef`).
function ocrCredentials(rt, host, auxCreds) {
  const allowedRefs = new Set(['DEEPSEEK_API_KEY'])
  const customRef = rt.config?.ocr?.keyRef
  if (typeof customRef === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(customRef)) {
    allowedRefs.add(customRef)
  }
  return {
    async describe(ref) {
      if (!allowedRefs.has(ref)) return { configured: false, writable: false }
      const botInfo = await auxCreds.describe(ref).catch(() => undefined)
      if (botInfo?.configured === true) return { configured: true, writable: false }
      const hostInfo = await serviceOf(host, 'credentials')?.describe?.(ref).catch(() => undefined)
      return {
        configured: hostInfo?.configured === true,
        writable: false,
        ...(typeof hostInfo?.reason === 'string' && hostInfo.reason !== '' ? { reason: hostInfo.reason } : {}),
      }
    },
    async resolve(ref) {
      if (!allowedRefs.has(ref)) return undefined
      const botKey = await auxCreds.resolve(ref).catch(() => undefined)
      if (botKey !== undefined) return botKey
      return serviceOf(host, 'credentials')?.resolve?.(ref)
    },
  }
}

export function installBotModelServices(rt, host = rt.ctx) {
  const scope = new Context()
  host.effect(() => () => scope.fiber.dispose(), 'Bots: local agent registry')
  const cliLlm = new LlmRuntime(scope)
  const { llm, forwarding, isPrivateLocalRoute } = modelDirectory(host, scope, cliLlm)
  const encodeRoute = route => encodeSelection(route, isPrivateLocalRoute)
  for (const name of ['fs', 'attachments']) {
    const service = host.get?.(name)
    if (service) scope.provide(name, service)
  }
  const agentDefaultModel = {
    currentSelection: () => serviceOf(host, 'agentDefaultModel')?.currentSelection?.(),
    saveSelection: refused,
  }
  // The provider directory only needs metadata. Never expose a shared key or
  // OAuth record to Bot-side editors, speech, or other auxiliary services.
  const credentials = {
    describe: async ref => ({ configured: (await serviceOf(host, 'credentials')?.describe?.(ref))?.configured === true, writable: false }),
    describeRecord: async key => ({ configured: (await serviceOf(host, 'credentials')?.describeRecord?.(key))?.configured === true }),
    resolve: async () => undefined, readRecord: async () => undefined, set: refused, unset: refused,
  }
  const settings = {
    writable: false, mutate: refused,
    describe: () => serviceOf(host, 'settings')?.describe?.({ redactSecrets: true }) ?? [],
  }
  const pluginInventory = createPluginInventoryAccessor(host)
  const services = {
    llm, credentials, settings, agentDefaultModel,
    sessionController: privateController(host.sessionController, llm),
    launchEnvironment: undefined, configEditor: undefined, deepseekAccount: undefined,
    pluginManager: undefined, authorization: undefined,
  }
  const privateEvents = new Set(['llm/stream', 'llm-pi-ai/request-headers'])
  const listeners = host[Symbol.for('dk-dsh-bots.privateListeners')]
  const overrides = {
    ...services,
    get pluginInventory() { return pluginInventory() },
    get: (name, ...args) => {
      if (name === 'pluginInventory') return pluginInventory()
      return Object.hasOwn(services, name) ? services[name] : host.get?.(name, ...args)
    },
    on(name, ...args) {
      if (name === 'llm/adapters-updated') scope.on(name, ...args)
      if (!privateEvents.has(name)) return host.on(name, ...args)
      const off = scope.on(name, ...args)
      listeners?.set(name, [...(listeners.get(name) ?? []), args[0]])
      return off
    },
  }
  const auxCreds = auxiliaryKeys(rt, host)
  rt.ctx = new Proxy(host, { get: (target, key) => Object.hasOwn(overrides, key) ? overrides[key] : Reflect.get(target, key, target) })
  rt.botModelServices = { native: true, llm, cliLlm, credentials: auxCreds, ocrCredentials: ocrCredentials(rt, host, auxCreds), agentDefaultModel, encodeSelection: encodeRoute, decodeSelection, listeners }
  rt.finishBotModelServices = () => {
    const workerSession = id => typeof id === 'string' && id.startsWith('session-dk-worker-')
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
      if (config?.reasoningEffort !== undefined) {
        if (rt.hasLoaded?.() === false) await rt.load?.()
        const decoded = decodeSelection(config)
        if (typeof decoded?.provider === 'string' && decoded.provider.trim() !== '' && (rt.isBotSession?.(agent?.id) || rt.workerOf?.(agent?.id))) {
          await llm.resolveCallConfig(decoded, signal)
        }
      }
      return config
    })
    const dispatchStream = (options, next) => {
      const id = options?.sessionId
      const worker = workerSession(id)
      if (worker && !rt.workerOf?.(id)) return unavailable()
      const owned = worker || rt.isTeamSession?.(id) === true
      const provider = options?.provider
      if (!owned) return encoded(provider) ? unavailable() : next()
      if (typeof provider !== 'string' || provider.trim() === '') return unavailable()
      if (!encoded(provider) && isPrivateLocalRoute(provider)) return unavailable()
      const decoded = decodeSelection(options)
      if (worker && isPrivateLocalRoute(decoded.provider)) return unavailable()
      if (typeof decoded.provider !== 'string' || decoded.provider.trim() === '') return unavailable()
      // Assistant replay metadata also carries the durable namespaced provider.
      const messages = Array.isArray(decoded.messages) ? decoded.messages.map(decodeMessage) : decoded.messages
      const changedMessages = Array.isArray(messages) && messages.some((msg, i) => msg !== decoded.messages[i])
      const request = changedMessages ? { ...decoded, messages } : decoded
      return llm.stream(request)
    }
    host.on('llm/stream', (options, next) => {
      if (forwarding.delete(options)) return next()
      if (rt.hasLoaded?.() === false) {
        return (async function* () {
          await rt.load?.()
          yield* dispatchStream(options, next)
        })()
      }
      return dispatchStream(options, next)
    }, { prepend: true })
  }
}
