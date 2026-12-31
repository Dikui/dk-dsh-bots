import { defineTool } from '@deepseek-ai/dsh-tools'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { BUNDLED_SKILL_RANK, isSkillName, renderSkillContent } from '@deepseek-ai/dsh-skill'
import {
  effectiveDshAccess as effectiveHostAccess,
  evaluateTool,
  isChiefBot,
  selectedSkillNamesOf,
  teamDisabledSkillsOf,
} from './bot-access-policy.js'
import { botCapabilitySkillDecision } from './extension-grants.js'
import { serviceOf } from './services.js'

const RUNTIME_SKILL_RANK = 250
const GESTURE_MASK = 'ds-bot-denied-gestures'

// The preset scans whitespace-delimited /name tokens in direct user text
// only. Never rewrite the claimed batch: other listeners need the originals.
function gestureNames(messages = []) {
  const names = new Set()
  for (const message of messages) {
    if (message?.source?.kind !== 'user' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type !== 'text' || typeof block.text !== 'string' || !block.text.includes('/')) continue
      for (const [, name] of block.text.matchAll(/(?:^|\s)\/(\S+)/g)) {
        if (isSkillName(name)) names.add(name)
      }
    }
  }
  return names
}

function normalizeResourceBase(base) {
  if (!base || typeof base !== 'object') return undefined
  if (base.kind === 'directory' && typeof base.path === 'string') {
    return typeof base.host === 'string' ? { kind: 'directory', path: base.path, host: base.host } : { kind: 'directory', path: base.path }
  }
  if (base.kind === 'url' && typeof base.url === 'string') return { kind: 'url', url: base.url }
  if (base.kind === 'opaque' && typeof base.description === 'string') return { kind: 'opaque', description: base.description }
  return undefined
}

function normalizeCandidate(candidate, providerName) {
  if (!candidate || typeof candidate !== 'object' || !isSkillName(candidate.name)) return undefined
  const description = typeof candidate.description === 'string' && candidate.description.length > 0
    ? candidate.description
    : candidate.name
  const invocation = candidate.invocation && typeof candidate.invocation.modelInvocable === 'boolean' && typeof candidate.invocation.userInvocable === 'boolean'
    ? candidate.invocation
    : { modelInvocable: true, userInvocable: true }
  const resourceBase = normalizeResourceBase(candidate.resourceBase)
  return {
    name: candidate.name,
    description,
    ...(typeof candidate.whenToUse === 'string' ? { whenToUse: candidate.whenToUse } : {}),
    invocation,
    source: typeof candidate.source === 'string' && candidate.source.length > 0 ? candidate.source : 'bundled',
    provider: providerName,
    rank: Number.isFinite(candidate.rank) ? candidate.rank : BUNDLED_SKILL_RANK,
    locator: candidate.locator ?? candidate.name,
    ...(resourceBase !== undefined ? { resourceBase } : {}),
    ...(typeof candidate.path === 'string' ? { path: candidate.path } : {}),
    ...(candidate.metadata && typeof candidate.metadata === 'object' ? { metadata: candidate.metadata } : {}),
  }
}

function hasSkillsRegistry(ctx) {
  const skills = serviceOf(ctx, 'skills')
  return typeof skills?.registerProvider === 'function'
}

export function hasGlobalSkillTool(rt) {
  const tools = serviceOf(rt?.ctx, 'tools')
  if (!tools) return false
  if (typeof tools.getRegistration === 'function') {
    try { if (tools.getRegistration('skill', undefined) !== undefined) return true } catch { /* ignore */ }
  }
  if (typeof tools.get === 'function') {
    try { if (tools.get('skill', undefined) !== undefined) return true } catch { /* ignore */ }
  }
  if (typeof tools.getAll === 'function') {
    try {
      const entries = tools.getAll(undefined)
      if (Array.isArray(entries) && !(entries.length === 1 && entries[0]?.name === 'run_code')) {
        return entries.some(entry => entry?.name === 'skill')
      }
    } catch { /* ignore */ }
  }
  return false
}

// Never publish Bot-owned providers into the unscoped global layer: each enabled
// Bot mounts its bundled and capability skill providers inside `agent.ctx` via
// scope-aware `ctx.skills`, leaving native sessions completely isolated.
export function installBotSkills(rt) {
  const providers = []
  const scopes = new Map()
  const scopedSkillCache = new Map()
  let nextFallbackId = 1

  const policyEvaluate = (id, name, opts) => (
    typeof rt.botAccessPolicy?.evaluateTool === 'function'
      ? rt.botAccessPolicy.evaluateTool(id, name, opts)
      : evaluateTool(rt, id, name, opts)
  )
  // Effective host access always comes from the policy module so Bot-owned
  // extension grants never leak into the host allowlist.
  const dshAccessOf = id => {
    const botId = rt.selfOf?.(id)
    const bot = botId ? rt.botOf?.(botId) : undefined
    return effectiveHostAccess(rt, bot)
  }
  // Legacy rules read the Bot's own dshAccess, not the effective host list: a Bot
  // whose host skills are explicitly disabled (or whose host skill is not
  // selected) keeps its Bot-owned capability skills usable.
  const botAccessOf = id => {
    const botId = rt.selfOf?.(id)
    const bot = botId ? rt.botOf?.(botId) : undefined
    return bot?.dshAccess && typeof bot.dshAccess === 'object' ? bot.dshAccess : {}
  }
  const isGlobalSkillsDisabled = id => botAccessOf(id).skills === false
  const isOwnCapabilitySkill = (id, name) => {
    const items = rt.botCapabilitySkills?.(id)
    return Array.isArray(items) && items.some(skill => skill?.name === name)
  }
  // Host skills (DSH global/bundled skills) are gated by team disable lists
  // and, when `dshAccess.selected` exists, only by the explicit selection.
  // Bot-owned capability skills never go through this gate.
  const hostSkillFilter = id => {
    const disabled = teamDisabledSkillsOf(rt)
    const access = dshAccessOf(id)
    const selected = !isChiefBot(rt, rt.selfOf?.(id)) && Array.isArray(access.selected) ? selectedSkillNamesOf(access) : undefined
    return name => typeof name === 'string' && name !== '' && !disabled.has(name)
      && access.skills !== false && (selected === undefined || selected.has(name))
  }
  // Skills from Bot-layer providers (shared Bot plugins, goal helpers) are not
  // DSH host skills: selection and team-disabled host skills never hide them.
  const isBotLayerProvider = provider => typeof provider === 'string'
    && providers.some(entry => entry.providerName === provider)
  const isBotLayerSkill = name => providers.some(entry => entry.entries?.has(name))
  const isAllowedScopedSkill = (id, item, hostAllowed = hostSkillFilter(id)) => {
    if (!item || typeof item.name !== 'string') return false
    // Bot-owned capability skills are discovery only: a listing never authorizes
    // a skill whose member grant is missing, changed or revoked.
    if (item.provider === 'ds-bot-capabilities') {
      return botCapabilitySkillDecision(rt, id, item.name) === true
    }
    if (isBotLayerProvider(item.provider)) return true
    // When a Bot owns a capability or Bot-layer skill with the same name, do
    // not also admit a shadowed host-provider entry under that name.
    if (typeof item.provider === 'string' && item.provider !== '') {
      if (isOwnCapabilitySkill(id, item.name) || isBotLayerSkill(item.name)) return false
    } else {
      if (isOwnCapabilitySkill(id, item.name)) return botCapabilitySkillDecision(rt, id, item.name) === true
      if (isBotLayerSkill(item.name)) return true
    }
    return hostAllowed(item.name)
  }
  // Whether the skill surface is switched on at all for this Bot. Host rules
  // (evaluateTool) only decide host skills; a Bot-owned capability skill with
  // an approved grant is still callable when host skills are off. An explicit
  // `dshAccess.deny` of the skill tool still closes the surface.
  const isSkillsEnabled = id => {
    if (!rt.isBotSession?.(id)) return false
    if (policyEvaluate(id, 'skill', { skipAllowlistCheck: true }).allow === true) return true
    // Host skills are off, but Bot-owned capability skills stay callable when
    // the Bot actually holds one and the skill tool itself is not denied.
    if (hasDenyPattern(botAccessOf(id).deny, 'skill')) return false
    if ((rt.botCapabilitySkills?.(id) ?? []).length > 0) return true
    return providers.some(provider => !provider.disposed && provider.pluginLayer === true)
  }
  const hasDenyPattern = (deny, name) => (Array.isArray(deny) ? deny : []).some(pattern => (
    typeof pattern === 'string' && (pattern === name || pattern === '*' || (pattern.endsWith('*') && name.startsWith(pattern.slice(0, -1))))
  ))
  const inheritsGlobalSkills = id => Boolean(
    rt.isBotSession?.(id)
    && !isGlobalSkillsDisabled(id)
    && policyEvaluate(id, 'skill', { held: { isolated: true, added: new Set() }, requireScoped: true }).allow === true,
  )
  // Under explicit selection isolation (v0.0.78), no Bot uses the unfiltered
  // native global `skill` tool/listing; all skills route through the filtered
  // Bot-owned skill tool.
  const usesNativeSkillTool = () => false

  const mountProviderIntoScope = (scope, skillsSvc, entry) => {
    if (entry.disposed) return
    const wrappedName = entry.providerName
    const rawByKey = new Map()
    let invalidateFn
    const dispose = skillsSvc.registerProvider((control) => {
      invalidateFn = control.invalidate
      entry.invalidators.add(invalidateFn)
      return {
        name: wrappedName,
        async list(options) {
          await entry.ready
          if (entry.disposed || !entry.provider) return []
          const raw = await entry.provider.list(options)
          if (entry.disposed) return []
          const listItems = Array.isArray(raw) ? raw : (raw?.candidates ?? [])
          const complete = Array.isArray(raw) ? true : raw?.complete !== false
          rawByKey.clear()
          const candidates = []
          for (const rawCandidate of listItems) {
            const norm = normalizeCandidate(rawCandidate, wrappedName)
            if (!norm) continue
            rawByKey.set(norm.name, rawCandidate)
            candidates.push(norm)
          }
          return complete ? candidates : { candidates, complete: false }
        },
        async get(candidate, options) {
          await entry.ready
          if (entry.disposed || !entry.provider) return undefined
          const orig = rawByKey.get(candidate?.name) ?? candidate
          const loaded = await entry.provider.get(orig, options)
          if (entry.disposed || !loaded || typeof loaded.content !== 'string') return undefined
          const base = normalizeCandidate({ ...candidate, ...loaded }, wrappedName) ?? candidate
          return {
            ...base,
            content: loaded.content,
            provider: wrappedName,
          }
        },
      }
    })
    let unmounted = false
    const unmount = () => {
      if (unmounted) return
      unmounted = true
      if (invalidateFn) entry.invalidators.delete(invalidateFn)
      entry.scopeDisposers.delete(scope)
      const at = scope.disposers.indexOf(unmount)
      if (at !== -1) scope.disposers.splice(at, 1)
      dispose()
    }
    entry.scopeDisposers.set(scope, unmount)
    scope.disposers.push(unmount)
  }

  const mountCapabilitiesIntoScope = (scope, skillsSvc, id) => {
    const CAP_PROVIDER = 'ds-bot-capabilities'
    const snapshots = new Map()
    const dispose = skillsSvc.registerProvider((control) => {
      scope.invalidateCaps = control.invalidate
      return {
        name: CAP_PROVIDER,
        async list() {
          snapshots.clear()
          const items = (rt.botCapabilitySkills?.(id) ?? [])
            .filter(skill => botCapabilitySkillDecision(rt, id, skill?.name) === true)
          const out = []
          for (const skill of items) {
            const norm = normalizeCandidate({
              ...skill,
              source: skill?.source ?? 'runtime',
              rank: RUNTIME_SKILL_RANK,
              locator: skill?.name,
            }, CAP_PROVIDER)
            if (!norm) continue
            snapshots.set(norm.name, skill)
            out.push(norm)
          }
          return out
        },
        async get(candidate) {
          // The grant is checked again on every load, not trusted from the listing.
          if (botCapabilitySkillDecision(rt, id, candidate?.name) !== true) return undefined
          const live = rt.botCapabilitySkills?.(id)?.find(skill => skill?.name === candidate?.name)
          const skill = live ?? snapshots.get(candidate?.name)
          if (!skill || typeof skill.content !== 'string') return undefined
          const base = normalizeCandidate({
            ...skill,
            source: skill?.source ?? 'runtime',
            rank: RUNTIME_SKILL_RANK,
            locator: skill?.name,
          }, CAP_PROVIDER) ?? candidate
          return {
            ...base,
            content: skill.content,
            provider: CAP_PROVIDER,
          }
        },
      }
    })
    scope.disposers.push(dispose)
  }

  const cleanupScope = (id, expected) => {
    const current = scopes.get(id)
    if (!current || (expected !== undefined && current !== expected)) return
    scopes.delete(id)
    scopedSkillCache.delete(id)
    current.disposed = true
    current.invalidateCaps = undefined
    current.childSkills = undefined
    for (const dispose of current.disposers.splice(0).reverse()) {
      try { dispose() } catch { /* already disposed */ }
    }
    try {
      const done = current.fiber?.dispose?.()
      if (done && typeof done.then === 'function') void Promise.resolve(done).catch(() => {})
    } catch { /* already disposed */ }
    current.resolveReady?.()
  }

  const refreshScopedCatalog = async (id, agent, skillsSvc) => {
    if (!skillsSvc || typeof skillsSvc.list !== 'function' || !inheritsGlobalSkills(id)) {
      scopedSkillCache.delete(id)
      return
    }
    try {
      const list = await skillsSvc.list({ scope: agent })
      if (!Array.isArray(list)) return
      const hostAllowed = hostSkillFilter(id)
      const mapped = list.filter(item => item?.invocation?.modelInvocable !== false && isAllowedScopedSkill(id, item, hostAllowed))
      if (scopes.get(id)?.agent === agent && isSkillsEnabled(id)) scopedSkillCache.set(id, mapped)
    } catch { /* keep fallback catalog on transient listing errors */ }
  }

  // A failed refresh may leave old summaries, never old permissions. Retain
  // the provider identity until rechecking the current grants at publication.
  const visibleScopedSkills = id => {
    const hostAllowed = hostSkillFilter(id)
    return scopedSkillCache.get(id)
      .filter(item => isAllowedScopedSkill(id, item, hostAllowed))
      .map(({ name, description, source }) => ({ name, description, source: source ?? 'runtime' }))
  }

  const syncBotSkillsScope = async (agent, opts = {}, thirdArg) => {
    if (typeof agent === 'string' && opts && typeof opts === 'object' && ('ctx' in opts || 'session' in opts)) {
      agent = opts
      opts = thirdArg ?? {}
    }
    const { awaitReady = false } = opts
    const id = agent?.session?.id ?? agent?.id
    const wantMount = Boolean(id && rt.isBotSession?.(id) && isSkillsEnabled(id) && hasSkillsRegistry(rt.ctx) && typeof agent?.ctx?.plugin === 'function')
    const existing = id === undefined ? undefined : scopes.get(id)
    if (existing !== undefined) {
      if (!wantMount || existing.agent !== agent) {
        cleanupScope(id, existing)
      } else {
        if (awaitReady) await existing.ready
        if (!usesNativeSkillTool(id) && existing.childSkills) {
          await refreshScopedCatalog(id, agent, existing.childSkills)
        }
        return
      }
    }
    if (!wantMount) return

    const scope = { id, agent, disposers: [], disposed: false, childSkills: undefined, invalidateCaps: undefined }
    scope.ready = new Promise((resolve) => { scope.resolveReady = resolve })
    scopes.set(id, scope)
    try {
      scope.fiber = agent.ctx.plugin({
        name: 'ds-bot-skills',
        inject: [],
        apply(child) {
          if (scope.disposed || scopes.get(id) !== scope) {
            scope.resolveReady?.()
            return
          }
          const skillsSvc = serviceOf(child, 'skills')
          scope.childSkills = skillsSvc
          if (typeof skillsSvc?.registerProvider === 'function') {
            for (const entry of providers) {
              try {
                mountProviderIntoScope(scope, skillsSvc, entry)
              } catch (error) {
                rt.warn?.('ds-bot: scoped skill provider %s failed for %s: %s', entry.providerName, id, error)
              }
            }
            try {
              mountCapabilitiesIntoScope(scope, skillsSvc, id)
            } catch (error) {
              rt.warn?.('ds-bot: capability skill provider failed for %s: %s', id, error)
            }
          }
          child.effect?.(() => () => { cleanupScope(id, scope) })
          scope.resolveReady?.()
        },
      })
    } catch (error) {
      cleanupScope(id, scope)
      rt.warn?.('ds-bot: mounting scoped skills for %s failed: %s', id, error)
      return
    }
    if (awaitReady) {
      await wait()
      let timer
      await Promise.race([
        scope.ready,
        Promise.resolve(scope.fiber?.await?.()).catch(() => {}),
        new Promise((resolve) => { timer = setTimeout(resolve, 2_000); timer.unref?.() }),
      ])
      clearTimeout(timer)
      if (!usesNativeSkillTool(id) && scope.childSkills) {
        await refreshScopedCatalog(id, agent, scope.childSkills)
      }
    } else {
      void scope.ready.then(() => {
        if (!scope.disposed && scopes.get(id) === scope && !usesNativeSkillTool(id) && scope.childSkills) {
          return refreshScopedCatalog(id, agent, scope.childSkills)
        }
      }).catch(() => {})
    }
  }

  rt.addBotSkillProvider = (factory, options = {}) => {
    const withControl = options?.withControl === true
    const entries = new Map()
    const invalidators = new Set()
    const scopeDisposers = new Map()
    const fallbackName = `ds-bot-provider-${nextFallbackId++}`
    const entry = {
      entries,
      invalidators,
      scopeDisposers,
      disposed: false,
      pluginLayer: withControl,
      provider: undefined,
      providerName: fallbackName,
      ready: undefined,
    }
    const refreshEntries = async () => {
      if (entry.disposed || !entry.provider) return
      try {
        const raw = await entry.provider.list()
        if (entry.disposed) return
        const listItems = Array.isArray(raw) ? raw : (raw?.candidates ?? [])
        entries.clear()
        for (const candidate of listItems) {
          entries.set(candidate.name, { candidate, get: () => entry.provider.get(candidate) })
        }
        for (const invalidate of invalidators) invalidate()
      } catch (error) {
        rt.warn?.('ds-bot: bundled skill catalog unavailable: %s', error)
      }
    }
    entry.ready = (async () => {
      try {
        const control = {
          invalidate: () => {
            if (!entry.disposed) void refreshEntries()
          },
        }
        const provider = withControl ? await factory(control) : await factory()
        if (entry.disposed) return
        entry.provider = provider
        if (typeof provider?.name === 'string' && provider.name.length > 0) entry.providerName = provider.name
        await refreshEntries()
      } catch (error) {
        rt.warn?.('ds-bot: bundled skill catalog unavailable: %s', error)
      }
    })()
    providers.push(entry)
    for (const scope of scopes.values()) {
      if (!scope.disposed && typeof scope.childSkills?.registerProvider === 'function') {
        try { mountProviderIntoScope(scope, scope.childSkills, entry) } catch { /* ignore late mount failure */ }
      }
    }
    if (entry.pluginLayer) {
      const agentsSvc = serviceOf(rt.ctx, 'agents')
      const liveAgents = typeof agentsSvc?.list === 'function' ? agentsSvc.list() : []
      for (const agent of Array.isArray(liveAgents) ? liveAgents : []) {
        const sid = agent?.session?.id ?? agent?.id
        if (sid && !scopes.has(sid) && rt.isBotSession?.(sid)) {
          void syncBotSkillsScope(agent)
        }
      }
    }
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      entry.disposed = true
      const at = providers.indexOf(entry)
      if (at !== -1) providers.splice(at, 1)
      for (const unmount of Array.from(entry.scopeDisposers.values())) {
        try { unmount() } catch { /* already disposed */ }
      }
      entry.scopeDisposers.clear()
      entry.entries.clear()
      entry.invalidators.clear()
      for (const [scopeId, scope] of scopes.entries()) {
        if (!scope.disposed && scope.childSkills && !usesNativeSkillTool(scopeId)) {
          void refreshScopedCatalog(scopeId, scope.agent, scope.childSkills)
        }
      }
    }
  }

  const catalog = id => {
    const entries = new Map()
    if (!isSkillsEnabled(id)) return entries
    // Every provider registered through addBotSkillProvider belongs to the Bot
    // layer (shared Bot plugins, goal helpers); host selection and team-disabled
    // host skills never filter them.
    for (const provider of providers) {
      if (botAccessOf(id).skills === false) break
      for (const [key, entry] of provider.entries) {
        entries.set(key, entry)
      }
    }
    for (const skill of rt.botCapabilitySkills?.(id) ?? []) {
      if (entries.has(skill.name)) continue
      if (botCapabilitySkillDecision(rt, id, skill.name) !== true) continue
      entries.set(skill.name, { candidate: skill, get: () => skill })
    }
    return entries
  }
  const listOwn = id => [...catalog(id).values()]
    .filter(({ candidate }) => candidate.invocation?.modelInvocable !== false)
    .map(({ candidate }) => ({ name: candidate.name, description: candidate.description, source: candidate.source ?? 'runtime' }))
  const wait = () => Promise.all(providers.map(provider => provider.ready))
  rt.listBotSkills = async id => {
    if (!isSkillsEnabled(id)) return []
    await wait()
    const scope = scopes.get(id)
    if (inheritsGlobalSkills(id) && scope?.childSkills && !usesNativeSkillTool(id)) {
      await refreshScopedCatalog(id, scope.agent, scope.childSkills)
      if (scopedSkillCache.has(id)) return visibleScopedSkills(id)
    }
    return listOwn(id)
  }
  rt.syncBotSkillsScope = syncBotSkillsScope
  rt.disposeBotSkillsScope = id => cleanupScope(id)
  rt.onBotSkillsChanged = id => {
    if (id === undefined) return
    const scope = scopes.get(id)
    if (!scope || scope.disposed) return
    scope.invalidateCaps?.()
    if (!usesNativeSkillTool(id) && scope.childSkills) {
      void refreshScopedCatalog(id, scope.agent, scope.childSkills)
    }
  }

  rt.ctx.systemPrompt?.section?.({
    name: 'bot-skills', order: 10311, interpolate: false,
    text({ agent }) {
      const id = agent?.session?.id ?? agent?.id
      if (!isSkillsEnabled(id)) return ''
      if (inheritsGlobalSkills(id) && usesNativeSkillTool(id) && hasSkillsRegistry(rt.ctx)) return ''
      const skills = inheritsGlobalSkills(id) && scopedSkillCache.has(id)
        ? visibleScopedSkills(id)
        : listOwn(id)
      return skills.length ? ['# Bot skills', 'Call skill with an exact name when applicable.', ...skills.map(({ name, description }) => `- ${name}: ${description}`)].join('\n') : ''
    },
  })
  rt.teamTools.push(defineTool({
    name: 'skill', description: 'Load a skill from this Bot’s own catalog.',
    parameters: { name: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute({ name }, exec) {
      const id = exec.agent?.session?.id ?? exec.agent?.id
      if (!rt.isBotSession?.(id)) throw new Error('Skill is not available to this Bot.')
      // Bot-owned capability skills are decided by their own approved grant,
      // never by host `dshAccess.skills`; an explicit deny of the skill tool
      // still closes the surface.
      const ownSkill = (rt.botCapabilitySkills?.(id) ?? []).find(skill => skill?.name === name)
      const capabilityMember = rt.botCapabilitySkillMember?.(id, name)
      if (ownSkill || capabilityMember !== undefined) {
        if (hasDenyPattern(botAccessOf(id).deny, 'skill')) {
          throw new Error('Skills are disabled for this Bot by dshAccess settings.')
        }
        if (botCapabilitySkillDecision(rt, id, name) !== true) {
          throw new Error(`Skill "${name}" is not authorized for this Bot.`)
        }
        if (!ownSkill || ownSkill.invocation?.modelInvocable === false) throw new Error('Skill is not available to this Bot.')
        const base = ownSkill.resourceBase?.path
        return base ? `Skill directory: ${base}\n\n${ownSkill.content}` : ownSkill.content
      }
      if (!isSkillsEnabled(id)) throw new Error('Skill is not available to this Bot.')
      await wait()
      // Unauthorized host skills are rejected before any provider lookup.
      if (!hostSkillFilter(id)(name) && !isBotLayerSkill(name)) throw new Error('Skill is not available to this Bot.')
      const scope = scopes.get(id)
      const skillsSvc = inheritsGlobalSkills(id)
        ? (scope?.childSkills ?? serviceOf(rt.ctx, 'skills'))
        : undefined
      if (skillsSvc && typeof skillsSvc.get === 'function') {
        const lookup = { scope: exec.agent, signal: exec.signal }
        const summary = (await skillsSvc.list(lookup)).find(item => item.name === name)
        if (!summary || summary.invocation?.modelInvocable === false || !isAllowedScopedSkill(id, summary)) {
          throw new Error('Skill is not available to this Bot.')
        }
        const loaded = await skillsSvc.get(name, lookup)
        if (loaded && loaded.invocation?.modelInvocable !== false && isAllowedScopedSkill(id, loaded)) return renderSkillContent(loaded)
        throw new Error('Skill is not available to this Bot.')
      }
      const entry = catalog(id).get(name)
      if (entry?.candidate.invocation?.modelInvocable === false) throw new Error('Skill is not available to this Bot.')
      const skill = await entry?.get()
      if (!skill || skill.invocation?.modelInvocable === false) throw new Error('Skill is not available to this Bot.')
      const base = skill.resourceBase?.path
      return base ? `Skill directory: ${base}\n\n${skill.content}` : skill.content
    },
  }))

  // Native /name loads bypass tool guards. Shadow denied names in the exact
  // Agent layer only while the preset processes this batch, including when
  // no Bot skill tool or capability provider is mounted.
  return async function withBotSkillGestures({ agent, messages, signal }, next) {
    const names = gestureNames(messages)
    if (!names.size) return next()
    const skills = serviceOf(agent.ctx, 'skills')
    const directory = serviceOf(agent.ctx, 'workingDirectory')
    if (!skills || !directory) return next()
    if (scopeOf(agent.ctx) !== agent) throw new Error('Cannot isolate Bot skill gestures.')
    const id = agent.session.id
    const host = directory.host(agent.session)
    const lookup = host === undefined
      ? { scope: agent, signal, cwd: await directory.ensure(agent, signal) }
      : { scope: agent, signal, cwd: host.cwd, host: host.id, hostIsOnlyMachine: serviceOf(agent.ctx, 'execHostPolicy')?.canSwitchHosts(agent.session) === false }
    if (isSkillsEnabled(id)) {
      const { skills: summaries } = await skills.snapshot(lookup)
      for (const item of summaries) {
        if (!names.has(item.name) || !item.invocation.userInvocable || !isAllowedScopedSkill(id, item)) continue
        if (item.provider !== 'ds-bot-capabilities' && rt.botCapabilitySkillMember?.(id, item.name) !== undefined) continue
        if (isGlobalSkillsDisabled(id) && item.provider !== 'ds-bot-capabilities') continue
        names.delete(item.name)
      }
    }
    if (!names.size) return next()
    const dispose = skills.registerProvider(() => ({
      name: GESTURE_MASK,
      async list() {
        return [...names].map(name => ({
          name, description: name, provider: GESTURE_MASK, source: 'runtime', locator: name,
          rank: RUNTIME_SKILL_RANK, invocation: { userInvocable: false, modelInvocable: false },
        }))
      },
      async get() { return undefined },
    }))
    try {
      // Scope, not rank, shadows the host and preset. Fail closed if another
      // provider in this Agent's own layer prevents the mask from winning.
      const { skills: winners } = await skills.snapshot(lookup)
      const masked = new Set(winners.filter(item => item.provider === GESTURE_MASK).map(item => item.name))
      if ([...names].some(name => !masked.has(name))) {
        throw new Error('Cannot isolate Bot skill gestures.')
      }
      return await next()
    } finally {
      dispose()
    }
  }
}
