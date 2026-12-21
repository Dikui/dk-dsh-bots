// Memory facade (Batch 6 unification; P0-5 + Section 五 Auto-Dream seams).
//
// Sole host owner of the `rt.*` memory contract after retiring legacy `src/host/memory.js`,
// `memory-review.js`, `memory-tidy.js`, `memory-pending.js`, and `memory-search.js`.
// Runtime operations delegate to `rt.externalMemoryBridge` (mounted by `memory-engine-bridge.js`
// from bundled `src/host/embedded-memory/`).
//
// Register `memoryFacade` in `index.js` (`MODULES`) immediately BEFORE `memoryEngineBridge`.
// Preserved companion files: `memory-entries.js`, `memory-copy.js`, `memory-legacy-import.js`.
//
// Section 五 Auto-Dream reserved hooks (next phase, built on `embedded-memory`):
// 1. `rt.botShot(bot, system, text, tag, { reviewRoute, signal })` (cacheKey + request tag).
// 2. `rt.learningMemoryLines(botId, budget)` (delegated to `memory-engine-bridge.js`).
// 3. `Capabilities` write entry points (`capabilitySave(..., { ui: false })`, `bot-capability`,
//    `canBotEditCapability` / `validateCapabilityName`).
// 4. Optional adapter guard hooks (`guards.onDreamComplete`, `guards.onProposal`).
// 5. `state.prefs.learning` key & Inbox proposal card data shape.
// 6. `prefs.memoryReviewModel` & `memoryEnabled: true` (`memoryReviewAvailable`).
// 7. Dream outputs pass through `secretGuard` (`looksSecret`), private Bot isolation,
//    fail-closed group vault masking (`projectMemory*`), and Worker session exclusion.

import { stableCacheKey } from './cache-key.js'
import {
  GROUP_HEADING,
  GROUP_MEMORY_SOURCE,
  MEMORY_RECALL_SOURCE,
  MEMORY_UPDATE_SOURCE,
  OWN_HEADING,
  OWN_MEMORY_SOURCE,
} from './memory-copy.js'
import { assembleLlmStream } from './models.js'
import { chooseEffort, startActivity } from './model-activity.js'
import { splitRef, stripReasoning } from './text.js'

export {
  MEMORY_LIMITS,
  addLink,
  cleanEntry,
  cleanTopic,
  formatEntry,
  insertEntry,
  looksLikeKey,
  looksSecret,
  matchEntries,
  parseAsk,
  parseMemory,
  parseReview,
  removeLink,
  reviewEntries,
  splitMeta,
} from './memory-entries.js'
export { writtenIn } from './memory-copy.js'

const MEMORY_OFF_MESSAGE = 'Memory is turned off on this host'
const MODEL_TIMEOUT_MS = 120_000
const SUMMARY_MAX_TOKENS = 16_384
const SUMMARY_RETRY_MAX_TOKENS = 32_768
const MEMORY_MESSAGE_KINDS = new Set([
  OWN_MEMORY_SOURCE,
  GROUP_MEMORY_SOURCE,
  MEMORY_RECALL_SOURCE,
  MEMORY_UPDATE_SOURCE,
])

function providerFailure(failure) {
  const label = [failure?.code, failure?.status].filter(part => part !== undefined && part !== '').join(' ')
  return new Error(`The provider returned an error${label === '' ? '' : ` (${label})`}: ${failure?.message ?? 'no message'}`)
}

export const MEMORY_CONTRACT_NAMES = Object.freeze([
  'memoryEnabled',
  'memoryEndpoint',
  'memoryEdit',
  'memoryAdd',
  'renewMemory',
  'archiveBotMemory',
  'archiveGroupMemory',
  'memoryNews',
  'memoryReviews',
  'botShot',
  'projectMemoryForGroup',
  'projectGroupMemoryMessage',
  'hasGroupMemory',
  'flushMemoryBeforeCompaction',
  'freshMemoryView',
  'learningMemoryLines',
])

export function createMemoryFacade(rt) {
  return {
    get memoryEnabled() {
      return rt.memoryEnabled === true
    },
    async memoryEndpoint(endpoint, body) {
      if (typeof rt.memoryEndpoint !== 'function') throw new Error(MEMORY_OFF_MESSAGE)
      return rt.memoryEndpoint(endpoint, body)
    },
    async memoryEdit(body) {
      if (typeof rt.memoryEdit !== 'function') throw new Error(MEMORY_OFF_MESSAGE)
      return rt.memoryEdit(body)
    },
    async memoryAdd(body) {
      if (typeof rt.memoryAdd !== 'function') throw new Error(MEMORY_OFF_MESSAGE)
      return rt.memoryAdd(body)
    },
    renewMemory(sessionId) {
      return rt.renewMemory?.(sessionId)
    },
    async archiveBotMemory(botId) {
      if (typeof rt.archiveBotMemory !== 'function') return undefined
      return rt.archiveBotMemory(botId)
    },
    async archiveGroupMemory(room) {
      if (typeof rt.archiveGroupMemory !== 'function') return undefined
      return rt.archiveGroupMemory(room)
    },
    memoryNews() {
      return rt.memoryNews?.() ?? {}
    },
    memoryReviews() {
      return rt.memoryReviews?.() ?? 0
    },
    async botShot(bot, system, text, tag, options) {
      if (typeof rt.botShot !== 'function') throw new Error(MEMORY_OFF_MESSAGE)
      return rt.botShot(bot, system, text, tag, options)
    },
    projectMemoryForGroup(roomId, value) {
      return typeof rt.projectMemoryForGroup === 'function'
        ? rt.projectMemoryForGroup(roomId, value)
        : value
    },
    projectGroupMemoryMessage(sessionId, message) {
      return typeof rt.projectGroupMemoryMessage === 'function'
        ? rt.projectGroupMemoryMessage(sessionId, message)
        : message
    },
    hasGroupMemory(roomId) {
      return rt.hasGroupMemory?.(roomId) === true
    },
    async flushMemoryBeforeCompaction(sessionId, opts) {
      if (typeof rt.flushMemoryBeforeCompaction !== 'function') return null
      return rt.flushMemoryBeforeCompaction(sessionId, opts)
    },
    freshMemoryView(sessionId) {
      return rt.freshMemoryView?.(sessionId)
    },
    async learningMemoryLines(botId, budget = 3_000) {
      if (typeof rt.learningMemoryLines !== 'function') return []
      return rt.learningMemoryLines(botId, budget)
    },
  }
}

export function install(rt) {
  const { ctx, config } = rt

  const roomIdOf = sessionId => rt.groupOwners?.get(sessionId)?.roomId
    ?? rt.taskOwners?.get(sessionId)?.roomId
    ?? rt.pastOwners?.get(sessionId)?.roomId

  // Fail-closed group vault masking (P0-5): every group-facing memory view, prompt section,
  // snapshot message, and error string passes through `rt.redactGroupVault`.
  const projectMemory = (roomId, value) => {
    if (roomId === undefined) return value
    const room = rt.roomOf?.(roomId)
    if (room === undefined) return value
    return rt.redactGroupVault?.(rt.sessionOfRoom(room), value) ?? value
  }
  const projectMemoryMessage = (roomId, message) => {
    if (!MEMORY_MESSAGE_KINDS.has(message?.source?.kind)) return message
    const content = Array.isArray(message.content) ? message.content.map(block => {
      if (block?.type !== 'text') return block
      const text = projectMemory(roomId, block.text)
      return text === block.text ? block : { ...block, text }
    }) : undefined
    const sections = Array.isArray(message.source.sections) ? message.source.sections.map(section => {
      if (section === null || typeof section !== 'object') return section
      const text = projectMemory(roomId, section.text)
      return text === section.text ? section : { ...section, text }
    }) : undefined
    if (!content?.some((block, index) => block !== message.content[index])
      && !sections?.some((section, index) => section !== message.source.sections[index])) return message
    return {
      ...message,
      ...(content === undefined ? {} : { content }),
      source: { ...message.source, ...(sections === undefined ? {} : { sections }) },
    }
  }
  const projectMemorySection = (sessionId, text) => {
    const roomId = roomIdOf(sessionId)
    if (roomId === undefined || typeof text !== 'string' || text === '') return text
    const at = [OWN_HEADING, GROUP_HEADING].map(mark => text.indexOf(mark)).filter(index => index >= 0)
    if (at.length === 0) return text
    const start = Math.min(...at)
    return text.slice(0, start) + projectMemory(roomId, text.slice(start))
  }
  async function withMemoryProjection(body, run) {
    const roomId = body?.roomId == null ? undefined : String(body.roomId)
    if (roomId === undefined || rt.roomOf?.(roomId) === undefined) return run()
    try {
      return await run()
    } catch (error) {
      await rt.loadSecrets?.()
      const message = projectMemory(roomId, error?.message)
      if (message === error?.message) throw error
      throw Object.assign(new Error(message), { code: error.code })
    }
  }

  // A Bot's auxiliary memory calls (panel summaries, Q&A, Auto-Dream, learning) run
  // with stable cache keys, request usage tags, optional `reviewRoute`, and abort signals.
  // An explicit `reviewRoute` wins unless the Bot itself is local; otherwise the shared
  // `prefs.memoryReviewModel` applies. Local-agent routes never get a forced effort.
  async function modelFor(bot, reviewRoute) {
    const own = splitRef(await rt.desiredModel(bot))
    const ownIsLocal = rt.isLocalAgentRoute?.(own?.provider) === true
    const configured = reviewRoute !== undefined ? reviewRoute : splitRef(rt.state?.prefs?.memoryReviewModel)
    if (configured !== undefined && !ownIsLocal && rt.isLocalAgentRoute?.(configured.provider) !== true) {
      return { route: configured, pinned: true }
    }
    const route = own ?? splitRef(await rt.defaultModel())
    if (route === undefined) throw new Error('No model is available. Add one in Settings > Models.')
    return { route, pinned: false }
  }
  const purposeOf = (tag, options) => options?.purpose ?? tag?.purpose
    ?? (tag?.kind === 'learning' ? 'learning' : 'summary')
  function activityStatus(error, signal, transport, timedOut) {
    if (signal?.aborted) return signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled'
    if (timedOut || error?.name === 'TimeoutError') return 'timeout'
    if (transport?.aborted && transport.reason?.name === 'TimeoutError') return 'timeout'
    return 'failed'
  }
  async function reviewSelection(bot, purpose, reviewRoute) {
    const { route, pinned } = await modelFor(bot, reviewRoute)
    if (rt.isLocalAgentRoute?.(route.provider) === true) {
      return { route, pinned, effort: undefined, requested: undefined }
    }
    const info = await ctx.llm.resolveModelInfo(route.provider, route.model).catch(() => undefined)
    const requested = rt.state?.prefs?.memoryReviewEffort
    return {
      route,
      pinned,
      effort: chooseEffort(info, requested, purpose),
      requested,
    }
  }
  const modelTimeoutMs = config?.memoryModelTimeoutMs ?? MODEL_TIMEOUT_MS
  const shotSignal = (signal) => {
    const timeout = AbortSignal.timeout(modelTimeoutMs)
    return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  }
  async function oneShot(route, system, text, tag, signal, purpose, routeFallback = false) {
    signal?.throwIfAborted()
    const info = await ctx.llm.resolveModelInfo(route.provider, route.model).catch(() => undefined)
    const requested = rt.state?.prefs?.memoryReviewEffort
    const effort = chooseEffort(info, requested, purpose)
    const fallbackEffort = Boolean(requested && requested !== effort)
    const first = Math.min(info?.defaultMaxTokens ?? SUMMARY_MAX_TOKENS, SUMMARY_MAX_TOKENS)
    const retry = first < SUMMARY_MAX_TOKENS ? SUMMARY_MAX_TOKENS : SUMMARY_RETRY_MAX_TOKENS
    const budgets = [first, retry]
    const messages = [{ role: 'user', content: [{ type: 'text', text }] }]
    if (tag !== undefined) rt.tagUsage?.(messages, tag)
    const cacheSessionId = typeof tag?.cacheKey === 'string' && tag.cacheKey !== ''
      ? stableCacheKey(tag.cacheKey, route.provider, route.model, effort ?? '', purpose ?? '')
      : tag?.sessionId
    let lastKind = 'stop'
    for (let attempt = 0; attempt < budgets.length; attempt += 1) {
      signal?.throwIfAborted()
      const maxTokens = budgets[attempt]
      const transport = shotSignal(signal)
      const callOptions = {
        provider: route.provider,
        model: route.model,
        ...(cacheSessionId === undefined ? {} : { sessionId: cacheSessionId }),
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
        system,
        messages,
        maxTokens,
        signal: transport,
      }
      const finishActivity = startActivity(rt, 'memory', {
        model: `${route.provider}/${route.model}`,
        effort,
        purpose,
        fallback: routeFallback || fallbackEffort,
      })
      let assembler
      try {
        assembler = await (rt.assembleLlm ? rt.assembleLlm(callOptions) : assembleLlmStream(ctx, callOptions, { backoff: rt.config?.llmRetryBackoff }))
      } catch (error) {
        finishActivity({ status: activityStatus(error, signal, transport), usage: error?.usage })
        throw error
      }
      if (signal?.aborted) {
        finishActivity({ status: activityStatus(undefined, signal, transport), usage: assembler.usage })
        signal.throwIfAborted()
      }
      const finish = assembler.finish
      if (finish.kind === 'aborted' && callOptions.signal.aborted) {
        finishActivity({ status: activityStatus(undefined, signal, transport), usage: assembler.usage })
        throw new Error(`${route.provider}/${route.model} did not answer within ${modelTimeoutMs / 1000} s`)
      }
      if (finish.kind === 'aborted') {
        finishActivity({ status: 'failed', usage: assembler.usage })
        throw new Error(finish.failure?.message ?? 'aborted')
      }
      if (finish.kind === 'error') {
        finishActivity({ status: 'failed', usage: assembler.usage })
        const failure = finish.failure
        const mayBeEmpty = failure?.code === 'EMPTY_RESPONSE' || failure?.status === 502
          || (failure?.code === 'SERVER' && failure.status === undefined)
        if (attempt !== 0 || !mayBeEmpty) throw providerFailure(failure)
        continue
      }
      const rawReply = assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
      let reply = rawReply
      if (rawReply !== '') {
        let validJson = false
        let probe = rawReply
        if (probe.startsWith('```') && probe.endsWith('```')) {
          const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/i.exec(probe)
          if (fenced) probe = fenced[1].trim()
        }
        if (probe.startsWith('{') && probe.endsWith('}')) {
          try { JSON.parse(probe); validJson = true } catch {}
        }
        if (!validJson) reply = stripReasoning(rawReply).trim()
      }
      if (finish.kind !== 'max-tokens' && reply !== '') {
        finishActivity({ status: 'ok', usage: assembler.usage })
        return reply
      }
      finishActivity({ status: 'failed', usage: assembler.usage })
      lastKind = finish.kind
    }
    const where = `${budgets.join(' and ')} output tokens`
    throw new Error(lastKind === 'max-tokens'
      ? `The model's answer was cut off at ${where}; no complete answer was written`
      : `The model wrote nothing within ${where}; no complete answer was written`)
  }
  async function botShot(bot, system, text, tag, { reviewRoute, signal, purpose: purposeOption } = {}) {
    const purpose = purposeOf(tag, { purpose: purposeOption })
    const { route, pinned } = await modelFor(bot, reviewRoute)
    signal?.throwIfAborted()
    if (rt.isLocalAgentRoute?.(route.provider) === true) {
      const transport = shotSignal(signal)
      const finishActivity = startActivity(rt, 'memory', {
        model: `${route.provider}/${route.model}`,
        effort: undefined,
        purpose,
        fallback: false,
      })
      let raw
      try {
        raw = await rt.localAgentAsk(tag?.sessionId ?? rt.chatOf?.(bot.id) ?? bot.id, { route: route.provider, model: route.model, system, prompt: text, kind: tag?.kind ?? 'memory', signal: transport })
      } catch (error) {
        finishActivity({ status: activityStatus(error, signal, transport), usage: error?.usage })
        throw error
      }
      const reply = String(raw ?? '').trim()
      if (reply === '') {
        finishActivity({ status: 'failed' })
        throw new Error(`${route.provider}/${route.model} wrote nothing; no answer was written`)
      }
      finishActivity({ status: 'ok' })
      return reply
    }
    if (pinned) return oneShot(route, system, text, tag, signal, purpose)
    try {
      return await oneShot(route, system, text, tag, signal, purpose)
    } catch (error) {
      signal?.throwIfAborted()
      const fallback = splitRef(await rt.defaultModel())
      if (fallback === undefined || (fallback.provider === route.provider && fallback.model === route.model)) throw error
      try {
        return await oneShot(fallback, system, text, tag, signal, purpose, true)
      } catch (again) {
        signal?.throwIfAborted()
        const said = failure => failure?.message ?? String(failure)
        throw new Error(`${route.provider}/${route.model}: ${said(error)}; ${fallback.provider}/${fallback.model}: ${said(again)}`)
      }
    }
  }
  rt.memoryReviewSelection = (bot, purpose) => reviewSelection(bot, purpose)

  const projectGroupMemoryMessage = (sessionId, message) => {
    const roomId = roomIdOf(sessionId) ?? rt.roomOwners?.get(sessionId)
    return roomId === undefined ? message : projectMemoryMessage(roomId, message)
  }

  if (config?.memory === false) {
    Object.assign(rt, {
      memoryEnabled: false,
      memoryReviewEnabled: () => false,
      autoDreamEnabled: () => false,
      memoryReviewChanged: () => {},
      renewMemory: () => {},
      freshMemoryView: () => undefined,
      archiveBotMemory: async () => {},
      archiveGroupMemory: async () => {},
      memoryEndpoint: async () => { throw new Error(MEMORY_OFF_MESSAGE) },
      memoryEdit: async () => { throw new Error(MEMORY_OFF_MESSAGE) },
      memoryAdd: async () => { throw new Error(MEMORY_OFF_MESSAGE) },
      memoryNews: () => ({}),
      memoryReviews: () => 0,
      hasGroupMemory: () => false,
      flushMemoryBeforeCompaction: async () => null,
      learningMemoryLines: async () => [],
      projectMemoryForGroup: (roomId, value) => projectMemory(roomId, value),
      projectGroupMemoryMessage,
      botShot,
      memoryFacade: createMemoryFacade(rt),
    })
    return
  }

  // Keep the exact section name and order (`10320`) to preserve prompt-prefix caching.
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'bot-memory',
    order: 10320,
    interpolate: false,
    text: context => projectMemorySection(context?.agent?.id, rt.externalMemoryBridge?.systemPromptText?.(context) ?? ''),
  }), 'ds-bot: memory section')

  const requireBridge = (method) => {
    const fn = rt.externalMemoryBridge?.[method]
    if (typeof fn !== 'function') throw new Error(MEMORY_OFF_MESSAGE)
    return fn
  }

  const renewMemory = (sessionId) => {
    if (typeof rt.externalMemoryBridge?.renewMemory === 'function') {
      return rt.externalMemoryBridge.renewMemory(sessionId)
    }
    return rt.externalMemoryBridge?.invalidateSession?.(sessionId)
  }

  const archivePathOf = result => (
    typeof result === 'string'
      ? result
      : (result?.archived === true && typeof result.path === 'string' ? result.path : undefined)
  )

  // Auto-Dream reads recent conversation, so its effective gate is separate
  // from automatic extraction without widening the processing scope of old
  // installs: with neither toggle set explicitly, a disabled review keeps it off.
  const autoDreamEffective = () => {
    if (rt.config?.autoDreamEnabled === false || rt.config?.memoryReview === false) return false
    const prefs = rt.state?.prefs
    if (prefs?.autoDreamEnabled === false) return false
    if (prefs?.autoDreamEnabled === true) return true
    return prefs?.memoryReview !== false
  }
  rt.autoDreamEnabled = autoDreamEffective

  Object.assign(rt, {
    memoryEnabled: true,
    memoryReviewEnabled: () => rt.config?.memoryReview !== false && rt.state?.prefs?.memoryReview !== false,
    memoryReviewChanged: () => {},
    memoryReviews: () => 0,
    botShot,
    projectMemoryForGroup: (roomId, value) => projectMemory(roomId, value),
    projectGroupMemoryMessage,
    memoryEndpoint: (endpoint, body) => withMemoryProjection(body, () => requireBridge('memoryEndpoint')(endpoint, body)),
    memoryEdit: body => withMemoryProjection(body, () => requireBridge('memoryEdit')(body)),
    memoryAdd: body => withMemoryProjection(body, () => requireBridge('memoryAdd')(body)),
    renewMemory,
    freshMemoryView: sessionId => rt.externalMemoryBridge?.freshMemoryView?.(sessionId),
    archiveBotMemory: async botId => archivePathOf(await rt.externalMemoryBridge?.archiveBotMemory?.(botId)),
    archiveGroupMemory: async room => archivePathOf(await rt.externalMemoryBridge?.archiveGroupMemory?.(room)),
    memoryNews: () => rt.externalMemoryBridge?.memoryNews?.() ?? {},
    hasGroupMemory: roomId => rt.externalMemoryBridge?.hasGroupMemory?.(roomId) === true,
    flushMemoryBeforeCompaction: async (sessionId, opts) => rt.externalMemoryBridge?.flushBeforeCompaction?.(sessionId, opts) ?? null,
    learningMemoryLines: async (botId, budget = 3_000) => (
      typeof rt.externalMemoryBridge?.learningMemoryLines === 'function'
        ? rt.externalMemoryBridge.learningMemoryLines(botId, budget)
        : []
    ),
    memoryFacade: createMemoryFacade(rt),
  })
}
