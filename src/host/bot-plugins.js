import { createHash } from 'node:crypto'

// Canonical plugin id: a compact module name without scope/prefix.
function pluginIdOf(pluginId) {
  if (typeof pluginId !== 'string') return ''
  const clean = pluginId.trim().replace(/^@deepseek-ai\//, '').replace(/^dsh:/, '')
  return clean
}

// Stable fingerprint of a tool registration's public definition (never secrets).
function toolFingerprint(def) {
  const canonical = value => {
    if (value === null) return 'null'
    const type = typeof value
    if (type === 'string' || type === 'boolean') return JSON.stringify(value)
    if (type === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'undefined'
    if (type !== 'object') return 'undefined'
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
    return `{${Object.keys(value).sort().map(key => (value[key] === undefined ? null : `${JSON.stringify(key)}:${canonical(value[key])}`)).join(',')}}`
  }
  const text = canonical({ name: def?.name ?? '', description: def?.description ?? '', parameters: def?.parameters ?? null })
  return createHash('sha256').update(text === 'undefined' ? '{}' : text).digest('hex')
}
// Dedicated Bots-only plugin layer owned by `dk-dsh-bots`.
// Everything registered here (tools, skill providers, prompt sections/contexts,
// and isolated Cordis plugins) is shared across Bots and never exposed to
// ordinary DSH sessions or DSH's public preset picker.
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { createScope } from '@deepseek-ai/dsh-scope'
import { isHardConflictTool } from './bot-access-policy.js'
import { serviceOf } from './services.js'

const DEFAULT_SECTION_ORDER = 10350
const DEFAULT_CONTEXT_ORDER = 1000
const RESERVED_BOT_TOOL_NAMES = new Set(['group_relay', 'run_code'])
const CORDIS_ROOT = Symbol.for('cordis.root')

const botSessionIdOf = context => context?.agent?.id ?? context?.scope?.id ?? context?.scope?.session?.id

function requireCleanName(value, label) {
  if (typeof value !== 'string' || value.trim() === '' || value.trim() !== value) {
    throw new Error(`${label} must be a non-empty trimmed string.`)
  }
  return value
}

function unwrapPluginModule(mod) {
  if (typeof mod === 'function' || typeof mod?.apply === 'function') return mod
  const fallback = mod?.default
  if (typeof fallback === 'function' || typeof fallback?.apply === 'function') return fallback
  return null
}

function resolveOrder(spec, promptSvc, getterName, fallback) {
  if (typeof spec.order === 'number' && Number.isFinite(spec.order)) return spec.order
  if (typeof spec.order === 'string' && typeof promptSvc?.[getterName] === 'function') {
    const resolved = promptSvc[getterName](spec.order)
    if (typeof resolved === 'number' && Number.isFinite(resolved)) return resolved
  }
  return fallback
}

function validatePlugin(plugin) {
  if (typeof plugin === 'function') return true
  return plugin !== null && typeof plugin === 'object' && typeof plugin.apply === 'function'
}

export function createBotPluginLayer(rt) {
  const { ctx } = rt
  const registeredTools = new Map()
  const registeredSkills = new Set()
  const registeredSections = new Map()
  const registeredContexts = new Map()
  const mountedPlugins = new Map()
  const pluginRecords = new Map()

  let seq = 0
  let skillSeq = 0
  let disposed = false
  let configuredReady = Promise.resolve()

  const isActiveBotContext = (context) => {
    const id = botSessionIdOf(context)
    return typeof id === 'string' && id !== '' && rt.isBotSession?.(id) === true
  }

  // Tools this Bot plugin layer exposes beyond the shared teamTools (plugin
  // registrations are shared, but the grant snapshot needs a per-Bot view with
  // their source identity). Capabilities reads this provider at call time.
  const botExtensionToolMembers = () => {
    const out = []
    for (const entry of registeredTools.values()) {
      if (!entry || typeof entry.name !== 'string' || entry.name === '') continue
      const source = typeof rt.toolSources === 'function' ? rt.toolSources(entry.name) : undefined
      const table = Array.isArray(source) ? undefined : source
      const pluginId = table?.pluginId ?? entry.pluginId ?? ''
      out.push({
        kind: 'mcp-tool', capability: '', server: pluginId, toolName: entry.name,
        sourceType: 'plugin',
        source: { pluginId, version: table?.version ?? '', ...(table?.scope ? { scope: table.scope } : {}) },
      })
    }
    return out
  }
  if (typeof rt.registerBotExtensionToolMembers === 'function') {
    rt.registerBotExtensionToolMembers(botExtensionToolMembers)
  }

  const registerTool = (def, meta = {}) => {
    if (disposed) throw new Error('Bot plugin layer is disposed.')
    if (def === null || typeof def !== 'object') {
      throw new Error('Bot tool definition must be an object.')
    }
    const name = requireCleanName(def.name, 'Bot tool name')
    if (typeof def.execute !== 'function') {
      throw new Error(`Bot tool "${name}" must provide an execute function.`)
    }
    if (RESERVED_BOT_TOOL_NAMES.has(name) || isHardConflictTool(rt, undefined, name)) {
      throw new Error(`Bot tool name "${name}" is reserved or conflicts with a Bot-managed tool.`)
    }
    if (!Array.isArray(rt.teamTools) || typeof rt.addTeamTool !== 'function' || typeof rt.removeTeamTool !== 'function') {
      throw new Error('Bot tool registrar unavailable.')
    }
    if (rt.teamTools.some(tool => tool?.name === name)) {
      throw new Error(`Bot tool "${name}" is already registered.`)
    }
    // A Bot plugin registering a tool is discovery, not an approval: the tool is
    // only callable while the Bot's extension grants carry an approved member
    // whose live source digest (plugin id, name, definition) still matches.
    const live = def
    let wrapped = live
    if (typeof rt.botExtensionDecision === 'function' || typeof rt.extensionDecisionFor === 'function') {
      wrapped = {
        ...live,
        async execute(args, exec) {
          const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id
          if (typeof sessionId === 'string') {
            const decide = rt.extensionDecisionFor ?? rt.botExtensionDecision
            const decision = decide(sessionId, live.name)
            if (decision !== true) throw new Error(`Tool "${live.name}" is not authorized for this Bot.`)
          }
          return live.execute(args, exec)
        },
      }
      if (typeof live.projectContent === 'function') wrapped.projectContent = (...a) => live.projectContent(...a)
    }
    const entry = { name, def: wrapped, pluginId: meta.pluginId ?? null }
    // Grant verification: a Bot-owned plugin tool is identified by its plugin id
    // and a fingerprint of its registration content (no free-form origin alone).
    const version = meta.version ?? (pluginIdOf(meta.pluginId) ? `${pluginIdOf(meta.pluginId)}@${toolFingerprint(def)}` : null)
    rt.addTeamTool(wrapped)
    const previous = rt.toolSources
    const known = new Map(Array.isArray(previous?.__known) ? previous.__known : [])
    const entrySource = meta.pluginId
      ? { pluginId: String(meta.pluginId), version: String(version ?? ''), ...(meta.scope ? { scope: meta.scope } : {}) }
      : undefined
    if (entrySource) {
      const existing = known.get(name)
      if (existing !== undefined && existing.pluginId !== entrySource.pluginId) {
        // A same-name registration from another plugin: keep both so the grant
        // verifier sees multiple sources and refuses to pin either one.
        known.set(name, Array.isArray(existing) ? [...existing, entrySource] : [existing, entrySource])
      } else {
        known.set(name, entrySource)
      }
      const toolSources = (query) => {
        if (query === undefined) return Object.fromEntries(known)
        const own = known.get(query)
        if (own !== undefined) return own
        return typeof previous === 'function' ? previous(query) : undefined
      }
      toolSources.__known = [...known]
      rt.toolSources = toolSources
    }
    registeredTools.set(name, entry)
    let released = false
    return () => {
      if (released) return
      released = true
      if (registeredTools.get(name) === entry) registeredTools.delete(name)
      if (rt.teamTools.includes(wrapped)) rt.removeTeamTool(name)
      else if (rt.teamTools.includes(def)) rt.removeTeamTool(name)
      if (entrySource) {
        if (known.get(name) === entrySource) known.delete(name)
        else if (Array.isArray(known.get(name))) {
          const rest = known.get(name).filter(item => item !== entrySource)
          if (rest.length === 1) known.set(name, rest[0])
          else if (rest.length === 0) known.delete(name)
          else known.set(name, rest)
        }
        const toolSources = (query) => {
          if (query === undefined) return Object.fromEntries(known)
          const own = known.get(query)
          if (own !== undefined) return own
          return typeof previous === 'function' ? previous(query) : undefined
        }
        toolSources.__known = [...known]
        rt.toolSources = toolSources
      }
    }
  }

  const registerSkillProvider = (factory, meta = {}) => {
    if (disposed) throw new Error('Bot plugin layer is disposed.')
    if (typeof factory !== 'function') {
      throw new Error('Bot skill provider factory must be a function.')
    }
    if (typeof rt.addBotSkillProvider !== 'function') {
      throw new Error('Bot skill provider registrar unavailable.')
    }
    const id = meta.id ?? `skill-provider-${++skillSeq}`
    const rawDispose = rt.addBotSkillProvider(factory, { withControl: true })
    let released = false
    const dispose = () => {
      if (released) return
      released = true
      registeredSkills.delete(entry)
      rawDispose?.()
    }
    const entry = { id, pluginId: meta.pluginId ?? null, dispose }
    registeredSkills.add(entry)
    return dispose
  }

  const registerPromptContribution = (kind, spec, meta = {}) => {
    if (disposed) throw new Error('Bot plugin layer is disposed.')
    if (spec === null || typeof spec !== 'object') {
      throw new Error(`Bot prompt ${kind} must be an object.`)
    }
    const name = requireCleanName(spec.name, `Bot prompt ${kind} name`)
    if (typeof spec.text !== 'string' && typeof spec.text !== 'function') {
      throw new Error(`Bot prompt ${kind} "${name}" must provide text as a string or function.`)
    }
    const table = kind === 'section' ? registeredSections : registeredContexts
    if (table.has(name)) {
      throw new Error(`Bot prompt ${kind} "${name}" is already registered.`)
    }
    const promptSvc = serviceOf(ctx, 'systemPrompt')
    const method = kind === 'section' ? 'section' : 'context'
    if (typeof promptSvc?.[method] !== 'function') {
      throw new Error(`systemPrompt.${method} service unavailable.`)
    }
    const order = resolveOrder(
      spec,
      promptSvc,
      kind === 'section' ? 'getSectionOrder' : 'getContextOrder',
      kind === 'section' ? DEFAULT_SECTION_ORDER : DEFAULT_CONTEXT_ORDER,
    )
    const rawDispose = promptSvc[method]({
      ...spec,
      name,
      order,
      text: (context) => {
        if (!isActiveBotContext(context)) return ''
        return typeof spec.text === 'function' ? spec.text(context) : spec.text
      },
    })
    let released = false
    const dispose = () => {
      if (released) return
      released = true
      if (table.get(name) === entry) table.delete(name)
      rawDispose?.()
    }
    const entry = { name, pluginId: meta.pluginId ?? null, dispose }
    table.set(name, entry)
    return dispose
  }

  const registerPromptSection = (spec, meta = {}) => registerPromptContribution('section', spec, meta)
  const registerPromptContext = (spec, meta = {}) => registerPromptContribution('context', spec, meta)

  const mountPlugin = (plugin, pluginConfig = {}, meta = {}) => {
    if (disposed) throw new Error('Bot plugin layer is disposed.')
    if (!validatePlugin(plugin)) {
      throw new Error('Bot plugin must be a function or an object with an apply() method.')
    }
    const id = meta.id ?? (typeof plugin?.name === 'string' && plugin.name ? plugin.name : `bot-plugin-${++seq}`)
    const name = meta.name ?? (typeof plugin?.name === 'string' && plugin.name ? plugin.name : id)
    if (mountedPlugins.has(id)) {
      throw new Error(`Bot plugin "${id}" is already mounted.`)
    }

    const scope = ctx?.[CORDIS_ROOT] ? createScope(ctx, {}) : undefined
    const base = scope?.ctx ?? ctx
    if (typeof base?.isolate !== 'function') {
      void scope?.dispose?.()
      throw new Error('This runtime cannot isolate Bot plugins.')
    }

    const ownedDisposers = new Set()
    const releases = []
    let scoped
    let fiber
    let applyPromise = Promise.resolve()
    let closed = false
    let disposePromise

    const trackDisposer = (fn) => {
      if (typeof fn !== 'function') return () => {}
      let released = false
      const wrapped = () => {
        if (released) return
        released = true
        ownedDisposers.delete(wrapped)
        return fn()
      }
      ownedDisposers.add(wrapped)
      return wrapped
    }

    const dispose = () => {
      if (disposePromise) return disposePromise
      closed = true
      mountedPlugins.delete(id)
      const record = pluginRecords.get(id)
      if (record?.status === 'mounted') pluginRecords.delete(id)
      disposePromise = (async () => {
        try {
          if (fiber !== undefined) {
            await fiber.dispose?.()
          }
        } finally {
          const pending = Array.from(ownedDisposers).reverse()
          ownedDisposers.clear()
          for (const fn of pending) {
            try { await fn() } catch (error) {
              rt.warn?.('ds-bot: bot plugin %s cleanup failed: %s', id, error?.message ?? error)
            }
          }
          if (scope !== undefined) {
            await scope.dispose()
          } else {
            for (const release of releases.splice(0).reverse()) {
              try { release?.() } catch { /* already released */ }
            }
          }
        }
      })()
      return disposePromise
    }

    const toolsShim = {
      register: def => trackDisposer(registerTool(def, { pluginId: id })),
      include(registry) {
        if (typeof registry?.getAll !== 'function') {
          throw new Error('tools.include() requires a registry with getAll().')
        }
        const defs = registry.getAll()
        const disposers = []
        try {
          for (const def of defs) disposers.push(registerTool(def, { pluginId: id }))
        } catch (error) {
          for (const undo of disposers.reverse()) {
            try { undo() } catch { /* rollback */ }
          }
          throw error
        }
        return trackDisposer(() => {
          for (const undo of disposers.reverse()) undo()
        })
      },
      guard(fn) {
        if (typeof fn !== 'function') {
          throw new Error('tools.guard() requires a function.')
        }
        const realTools = serviceOf(ctx, 'tools')
        if (typeof realTools?.guard !== 'function') return () => {}
        return trackDisposer(realTools.guard((exec) => {
          const execId = exec?.agent?.id ?? exec?.agent?.session?.id
          if (typeof execId !== 'string' || execId === '' || rt.isBotSession?.(execId) !== true) {
            return undefined
          }
          return fn(exec)
        }))
      },
      get: (toolName, scopeKey) => serviceOf(ctx, 'tools')?.get?.(toolName, scopeKey),
      getAll: scopeKey => serviceOf(ctx, 'tools')?.getAll?.(scopeKey) ?? [],
      has: (toolName, scopeKey) => serviceOf(ctx, 'tools')?.has?.(toolName, scopeKey) ?? false,
      registered: (toolName, scopeKey) => serviceOf(ctx, 'tools')?.registered?.(toolName, scopeKey),
    }

    const systemPromptShim = {
      section: spec => trackDisposer(registerPromptSection(spec, { pluginId: id })),
      context: spec => trackDisposer(registerPromptContext(spec, { pluginId: id })),
      getSectionOrder: orderName => serviceOf(ctx, 'systemPrompt')?.getSectionOrder?.(orderName),
      getContextOrder: orderName => serviceOf(ctx, 'systemPrompt')?.getContextOrder?.(orderName),
      assemble: assembleCtx => serviceOf(ctx, 'systemPrompt')?.assemble?.(assembleCtx),
    }

    const skillsShim = {
      registerProvider: create => trackDisposer(registerSkillProvider(create, { pluginId: id })),
      list: options => serviceOf(ctx, 'skills')?.list?.(options) ?? Promise.resolve([]),
      get: (skillName, options) => serviceOf(ctx, 'skills')?.get?.(skillName, options) ?? Promise.resolve(undefined),
    }

    try {
      scoped = base.isolate('tools').isolate('systemPrompt').isolate('skills')
      releases.push(
        scoped.provide('tools', toolsShim),
        scoped.provide('systemPrompt', systemPromptShim),
        scoped.provide('skills', skillsShim),
      )
      const handle = {
        id,
        name,
        await: async () => {
          await fiber?.await?.()
          await applyPromise
        },
        dispose,
      }
      mountedPlugins.set(id, handle)
      pluginRecords.set(id, { id, name, status: 'mounted' })

      if (typeof scoped.plugin === 'function') {
        fiber = scoped.plugin(plugin, pluginConfig)
      } else {
        const result = typeof plugin === 'function' ? plugin(scoped, pluginConfig) : plugin.apply(scoped, pluginConfig)
        if (typeof result === 'function') {
          trackDisposer(result)
        } else if (result !== undefined && result !== null && typeof result.then === 'function') {
          applyPromise = Promise.resolve(result).then((cleanup) => {
            if (typeof cleanup === 'function') {
              if (closed) void Promise.resolve(cleanup()).catch(() => {})
              else trackDisposer(cleanup)
            }
          })
        }
      }
      return handle
    } catch (error) {
      void dispose().catch(() => {})
      throw error
    }
  }

  const resolveConfiguredModule = async (specifier) => {
    if (typeof ctx?.loader?.import === 'function') {
      return ctx.loader.import(specifier)
    }
    if (specifier.startsWith('file:')) {
      return import(specifier)
    }
    try {
      const require = createRequire(ctx?.baseUrl ?? import.meta.url)
      const resolved = require.resolve(specifier)
      return import(pathToFileURL(resolved).href)
    } catch {
      return import(specifier)
    }
  }

  const loadConfiguredPlugins = (entries) => {
    const list = Array.isArray(entries) ? entries : []
    const run = async () => {
      for (const rawEntry of list) {
        if (disposed) break
        const entry = typeof rawEntry === 'string' ? { name: rawEntry } : rawEntry
        if (entry === null || typeof entry !== 'object') {
          rt.warn?.('ds-bot: ignoring invalid botPlugins entry: %s', String(rawEntry))
          continue
        }
        const rawName = typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name.trim() : undefined
        const inlinePlugin = entry.plugin
        const id = typeof entry.id === 'string' && entry.id.trim() !== ''
          ? entry.id.trim()
          : (rawName ?? (typeof inlinePlugin?.name === 'string' && inlinePlugin.name ? inlinePlugin.name : `bot-plugin-${++seq}`))
        const name = rawName ?? (typeof inlinePlugin?.name === 'string' && inlinePlugin.name ? inlinePlugin.name : id)
        if (entry.disabled === true) {
          pluginRecords.set(id, { id, name, status: 'disabled' })
          continue
        }
        const label = rawName ?? id
        try {
          let resolvedPlugin
          if (inlinePlugin !== undefined) {
            resolvedPlugin = inlinePlugin
          } else if (rawName !== undefined) {
            const mod = await resolveConfiguredModule(rawName)
            resolvedPlugin = unwrapPluginModule(mod)
            if (!resolvedPlugin) {
              throw new Error(`Module "${rawName}" does not export a plugin function or apply() object.`)
            }
          } else {
            throw new Error('Entry must specify a plugin name or inline plugin.')
          }
          if (disposed) break
          const handle = mountPlugin(resolvedPlugin, entry.config ?? {}, { id, name })
          await handle.await()
          if (disposed) {
            await handle.dispose()
            break
          }
        } catch (error) {
          const message = String(error?.message ?? error)
          pluginRecords.set(id, { id, name, status: 'failed', error: message })
          rt.warn?.('ds-bot: bot plugin %s failed to load: %s', label, message)
        }
      }
    }
    configuredReady = configuredReady.then(run, run)
    return configuredReady
  }

  const listBotPlugins = () => ({
    tools: [...registeredTools.values()].map(entry => ({ name: entry.name, pluginId: entry.pluginId })),
    skillProviders: [...registeredSkills.values()].map(entry => ({ id: entry.id, pluginId: entry.pluginId })),
    promptSections: [...registeredSections.values()].map(entry => ({ name: entry.name, pluginId: entry.pluginId })),
    promptContexts: [...registeredContexts.values()].map(entry => ({ name: entry.name, pluginId: entry.pluginId })),
    plugins: [...pluginRecords.values()].map(entry => ({ ...entry })),
  })

  const dispose = async () => {
    disposed = true
    await configuredReady.catch(() => {})
    for (const handle of Array.from(mountedPlugins.values()).reverse()) {
      try { await handle.dispose() } catch (error) {
        rt.warn?.('ds-bot: bot plugin %s dispose failed: %s', handle.id, error?.message ?? error)
      }
    }
    for (const entry of Array.from(registeredSkills).reverse()) {
      try { entry.dispose() } catch { /* already disposed */ }
    }
    for (const entry of Array.from(registeredSections.values()).reverse()) {
      try { entry.dispose() } catch { /* already disposed */ }
    }
    for (const entry of Array.from(registeredContexts.values()).reverse()) {
      try { entry.dispose() } catch { /* already disposed */ }
    }
    for (const entry of Array.from(registeredTools.values()).reverse()) {
      try {
        registeredTools.delete(entry.name)
        if (rt.teamTools.includes(entry.def)) rt.removeTeamTool(entry.name)
      } catch { /* already disposed */ }
    }
  }

  return {
    get ready() { return configuredReady },
    registerTool,
    registerSkillProvider,
    registerPromptSection,
    registerPromptContext,
    mountPlugin,
    loadConfiguredPlugins,
    listBotPlugins,
    dispose,
  }
}
