import { createHash } from 'node:crypto'
import { isPrefixReusableCompaction } from './cache-prefix.js'

const CACHE_KEY_MAX = 64
const ISSUED_KEYS_MAX = 4096
const issuedCacheKeys = new Set()

// Cache keys cross the wire to model providers (prompt_cache_key, session-id,
// x-client-request-id), so they are ALWAYS a one-way digest: a raw session id or
// call id must never leak verbatim into an outbound header, no matter how short.
// Structured tuple encoding keeps namespace boundaries unambiguous even when a
// part itself contains colons; the digest itself carries the namespace label so
// operators can still tell one key family from another without reversing it.
export function stableCacheKey(namespace, ...parts) {
  if (typeof namespace !== 'string' || namespace === '' || parts.some(part => typeof part !== 'string')) return undefined
  const encoded = JSON.stringify([namespace, ...parts])
  const label = namespace.replace(/[^\x21-\x7E]/g, '').replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'cache'
  const prefix = `h:${label}`
  const digest = createHash('sha256').update(encoded).digest('hex').slice(0, CACHE_KEY_MAX - prefix.length - 1)
  const key = `${prefix}:${digest}`
  if (issuedCacheKeys.size >= ISSUED_KEYS_MAX) {
    issuedCacheKeys.delete(issuedCacheKeys.values().next().value)
  }
  issuedCacheKeys.add(key)
  return key
}

export function isIssuedCacheKey(value) {
  return typeof value === 'string' && issuedCacheKeys.has(value)
}

export function install(rt) {
  // Route forked sessions onto their parent cache affinity root so providers that
  // partition prompt KV caches by session/cache key (such as OpenAI Responses /
  // ChatGPT plan) hit the parent's warm cache on step 1 instead of cold-starting.
  // Installed right before `usage` so all earlier hooks (tool scoping, images,
  // secrets) observe the real child sessionId first, while `usage` stays the last
  // `llm/stream` listener and still journals the real child via `originalSessionId`.
  const affinityOriginal = new WeakMap()
  const isCacheAffinityRewritten = options => options !== null && typeof options === 'object' && affinityOriginal.has(options)
  const originalSessionId = options => (options !== null && typeof options === 'object' ? affinityOriginal.get(options) : undefined)
  // Cordis waterfall listeners cannot pass a replacement request to `next()`, while
  // dsh-agent-loop freezes the request it built. A frozen request therefore re-enters
  // `llm/stream` through DSH's official public re-entry pattern, exactly like the tool
  // scoping, image, built-in pack, and secrets hooks: the rewritten copy is already
  // registered in `affinityOriginal`, so this listener passes it straight through while
  // every earlier DS Bot hook skips on `isCacheAffinityRewritten`, and `usage` (the
  // last listener) still journals the real child session via `originalSessionId`.
  rt.ctx.on?.('llm/stream', function cacheAffinitySession(options, next) {
    if (affinityOriginal.has(options)) return next()
    if (typeof options.sessionId !== 'string' || options.sessionId === '') return next()
    if (rt.ownRequest?.(options) && !['aside', 'compaction', 'handoff', 'steward'].includes(options.purpose)) return next()
    if (rt.isLocalAgentRoute?.(options.provider) === true) return next()
    const affinity = rt.cacheAffinityOf?.(options.sessionId) ?? options.sessionId
    let cacheSessionId
    if (options.purpose === 'session-title') {
      cacheSessionId = stableCacheKey('title', options.sessionId)
    } else if (options.purpose === 'aside' || (['compaction', 'handoff'].includes(options.purpose) && isPrefixReusableCompaction(options))) {
      // A compaction checkpoint or handoff note written on the conversation's exact
      // byte prefix shares the live session's cache key; every other checkpoint,
      // handoff retry, or steward decision stays inside the isolated compact namespace.
      cacheSessionId = stableCacheKey('session', affinity)
    } else if (['compaction', 'handoff', 'steward'].includes(options.purpose)) {
      cacheSessionId = stableCacheKey('compact', options.sessionId)
    } else if (options.purpose !== undefined) {
      return next()
    } else {
      cacheSessionId = stableCacheKey('session', affinity)
    }
    if (cacheSessionId === undefined || cacheSessionId === options.sessionId) return next()
    if (!Object.isFrozen(options)) {
      affinityOriginal.set(options, options.sessionId)
      options.sessionId = cacheSessionId
      return next()
    }
    const rewritten = Object.freeze({ ...options, sessionId: cacheSessionId })
    affinityOriginal.set(rewritten, options.sessionId)
    return rt.ctx.llm.stream(rewritten)
  })
  // Contribute standard session-affinity routing headers (`x-session-affinity`,
  // `x-session-id`) through DSH's official `llm-pi-ai/request-headers` waterfall
  // so multi-replica OpenAI-compatible clusters and gateways pin consecutive turns
  // to the same KV-cache replica. Only reuses digests genuinely minted in-process
  // by `stableCacheKey` (raw lookalike IDs are still hashed) and preserves any
  // user-configured header overrides.
  rt.ctx.on?.('llm-pi-ai/request-headers', function sessionAffinityHeaders(request, headers, next) {
    const raw = typeof request?.sessionId === 'string' ? request.sessionId : ''
    if (raw !== '' && typeof headers?.has === 'function' && typeof headers?.set === 'function') {
      const affinity = isIssuedCacheKey(raw) ? raw : stableCacheKey('session', raw)
      if (affinity !== undefined) {
        if (!headers.has('x-session-affinity')) headers.set('x-session-affinity', affinity)
        if (!headers.has('x-session-id')) headers.set('x-session-id', affinity)
      }
    }
    return next()
  })
  Object.assign(rt, { isCacheAffinityRewritten, originalSessionId })
}
