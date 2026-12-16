// DSH serves all API models. Only Local Agents and the Bot stream middleware
// live in a separate scope; they never register adapters on the host.
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { serviceOf, unwrapService } from './services.js'
import { encoded, decodeSelection, encodeSelection } from './bot-model-routes.js'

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
  const registry = provider => owns(provider) ? cli : native()
  const forwarding = new WeakSet()
  const llm = {
    listProviders: () => [...(native()?.listProviders?.() ?? []).filter(entry => !owns(entry.id)), ...cli.listProviders()],
    listConfigurableProviders: () => native()?.listConfigurableProviders?.() ?? [],
    registerAdapter: (...args) => cli.registerAdapter(...args),
    discoverModels: (...args) => native().discoverModels(...args),
    fileRequestText: ref => native().fileRequestText(ref),
    resolveCallConfig: (config, signal) => registry(config.provider).resolveCallConfig(config, signal),
    prepareCall: (config, signal) => registry(config.provider).prepareCall(config, signal),
    stream(options) {
      if (owns(options.provider)) return cli.stream(options)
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
  return { llm, forwarding }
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
  host.effect(() => () => scope.fiber.dispose(), 'Bots: local agent registry')
  const cliLlm = new LlmRuntime(scope)
  const { llm, forwarding } = modelDirectory(host, scope, cliLlm)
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
  const services = {
    llm, credentials, settings, agentDefaultModel,
    sessionController: privateController(host.sessionController, llm),
    launchEnvironment: undefined, configEditor: undefined, deepseekAccount: undefined,
    pluginManager: undefined, pluginInventory: undefined, authorization: undefined,
  }
  const privateEvents = new Set(['llm/stream', 'llm-pi-ai/request-headers'])
  const listeners = host[Symbol.for('dk-dsh-bots.privateListeners')]
  const overrides = {
    ...services,
    get: (name, ...args) => Object.hasOwn(services, name) ? services[name] : host.get?.(name, ...args),
    on(name, ...args) {
      if (name === 'llm/adapters-updated') scope.on(name, ...args)
      if (!privateEvents.has(name)) return host.on(name, ...args)
      const off = scope.on(name, ...args)
      listeners?.set(name, [...(listeners.get(name) ?? []), args[0]])
      return off
    },
  }
  rt.ctx = new Proxy(host, { get: (target, key) => Object.hasOwn(overrides, key) ? overrides[key] : Reflect.get(target, key, target) })
  rt.botModelServices = { native: true, llm, cliLlm, credentials: auxiliaryKeys(rt, host), agentDefaultModel, encodeSelection, decodeSelection, listeners }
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
      if (forwarding.delete(options)) return next()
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
