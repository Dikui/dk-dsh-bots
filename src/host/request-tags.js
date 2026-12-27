// Shared request tagging, auxiliary usage helpers, and prompt-cache send-evidence
// lifecycle extracted from usage.js so removing the Usage ledger never drops
// request isolation (`ownRequest`), `usageChunk`/`hourKeys`, or `cache-prefix.js`
// send tracking.
import { clearPendingSentRequests, clearPendingSentRequestsByOwner, noteSentRequest, releaseSentRequests, settleSentRequests } from './cache-prefix.js'
import { serviceOf } from './services.js'
import { startActivity } from './model-activity.js'

// Calls are summed per quarter hour, which every time zone offset divides.
const SLOT_MS = 15 * 60_000
const TRACKED_SESSION_IDS_MAX = 512
const installedByRt = new WeakMap()

export function usageChunk(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record?.type === 'chunk' && record.chunk?.type === 'usage') return record.chunk.usage
  }
  return undefined
}

// Every hour bucket in one time zone, as `YYYY-MM-DD HH`.
export function hourKeys(timeZone) {
  let format
  try {
    format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
  } catch {
    format = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
  }
  const cache = new Map()
  return (time) => {
    const slot = Math.floor(time / SLOT_MS)
    let key = cache.get(slot)
    if (key === undefined) {
      const part = Object.fromEntries(format.formatToParts(new Date(slot * SLOT_MS)).map(({ type, value }) => [type, value]))
      key = `${part.year}-${part.month}-${part.day} ${part.hour}`
      cache.set(slot, key)
    }
    return key
  }
}

export function install(rt) {
  if (installedByRt.has(rt)) return installedByRt.get(rt)
  const state = { hooks: {} }
  const { ctx } = rt
  let disposed = false
  const sendOwner = Symbol('ds-bot:usage-sends')
  const idleUnloadedSessions = new Set()
  const trackBounded = (set, id) => {
    if (set.has(id)) return
    if (set.size >= TRACKED_SESSION_IDS_MAX) {
      const oldest = set.values().next().value
      if (oldest !== undefined) set.delete(oldest)
    }
    set.add(id)
  }

  // DS Bot tags the requests it makes outside a Session with the Session they serve.
  const tags = new WeakMap()
  const tagUsage = (messages, tag) => {
    if (messages !== null && typeof messages === 'object') tags.set(messages, tag)
    return messages
  }
  const carryUsageTag = (from, to) => {
    const tag = from !== null && typeof from === 'object' ? tags.get(from) : undefined
    if (tag !== undefined) tagUsage(to, tag)
  }
  // DS Bot's own requests name the Session they serve, as some routes require, so
  // `sessionId` alone does not make a request that Session's own round; the tag does.
  const ownRequest = options => tags.has(options?.messages)

  ctx.effect?.(() => () => {
    disposed = true
    state.hooks = {}
    clearPendingSentRequestsByOwner(sendOwner)
    idleUnloadedSessions.clear()
  }, 'ds-bot: request tags')

  // A Session's own requests are in its log; its prompt prefix is noted here after
  // every rewrite hook (only the adapter's own projection follows).
  ctx.on('llm/stream', (options, next) => {
    if (disposed) return next()
    const tag = tags.get(options.messages)
    const logicalSessionId = rt.originalSessionId?.(options) ?? options.sessionId
    if (tag === undefined && logicalSessionId !== undefined && options.purpose === undefined) {
      state.hooks.noteSession?.(logicalSessionId)
      idleUnloadedSessions.delete(logicalSessionId)
      const liveSeq = serviceOf(ctx, 'sessions')?.get?.(logicalSessionId)?.seq
      noteSentRequest(
        logicalSessionId,
        options,
        liveSeq !== undefined ? { atSeq: liveSeq, owner: sendOwner } : { owner: sendOwner },
      )
      const stream = next()
      if (!options.provider || !options.model || !rt.isBotSession?.(logicalSessionId) || !stream?.[Symbol.asyncIterator]) return stream
      return (async function* trackBotRequest() {
        const finish = startActivity(rt, 'bot', {
          model: `${options.provider}/${options.model}`, effort: options.reasoningEffort, purpose: 'bot',
        })
        let status = 'failed'
        let usage
        try {
          for await (const chunk of stream) {
            if (chunk.type === 'usage') usage = chunk.usage
            if (chunk.type === 'finish') {
              const kind = chunk.reason?.kind
              if (kind === 'stop' || kind === 'tool-calls' || kind === 'max-tokens') status = 'ok'
              else if (chunk.reason?.failure?.code === 'TIMEOUT') status = 'timeout'
              else if (kind === 'aborted') status = 'cancelled'
            }
            yield chunk
          }
        } finally {
          if (options.signal?.aborted) status = options.signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled'
          finish({ status, usage })
        }
      })()
    }
    return state.hooks.meterStream
      ? state.hooks.meterStream(options, next, { tag, logicalSessionId })
      : next()
  })

  ctx.on?.('session/event', (session, event) => {
    if (disposed) return
    if (rt.isolatedHost && !rt.isTeamSession?.(session?.id)) return
    if (typeof session?.id !== 'string' || session.id === '') return
    // When a step or turn ends, every request it sent has either logged its answer
    // (the answer consumed its noted send) or settled without one; reclaim the
    // pending prefix digests of those failed requests at once instead of letting
    // them sit in memory until some later answer happens to arrive. Settlement
    // follows the causal step lifecycle, not the wall clock, so a stepped-back
    // clock cannot strand a send stamped in the future.
    if (event?.type === 'step/end' || event?.type === 'turn/end') {
      settleSentRequests(session.id, event.time)
    }
  })

  // Pending request digests leave with a Session that no longer answers in memory.
  // How much of the tiny evidence goes with it depends on why it left: only a
  // recoverable idle unload (which fires `onSessionReleased('idle-unload')` before
  // `handle.dispose()`) or an Agent restart under a still-live Session preserves the
  // answered baseline across reload; ordinary `session/disposed`, archiving, deletion,
  // retirement, and part replacement release the entire entry.
  rt.onSessionReleased?.((sessionId, { reason } = {}) => {
    if (reason === 'idle-unload') {
      trackBounded(idleUnloadedSessions, sessionId)
      clearPendingSentRequests(sessionId)
    } else {
      idleUnloadedSessions.delete(sessionId)
      releaseSentRequests(sessionId)
    }
  })
  const sessionDeleted = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    idleUnloadedSessions.delete(sessionId)
    releaseSentRequests(sessionId)
  }
  // 0.3: session-manager/session-deleted { sessionId }. 0.4: workspace/session-deleted { sessionIds }.
  ctx.on?.('session-manager/session-deleted', ({ sessionId } = {}) => sessionDeleted(sessionId))
  ctx.on?.('workspace/session-deleted', ({ sessionIds } = {}) => {
    if (Array.isArray(sessionIds)) for (const sessionId of sessionIds) sessionDeleted(sessionId)
  })
  ctx.on?.('session/disposed', (session) => {
    const id = session?.id
    if (typeof id !== 'string' || id === '') return
    if (idleUnloadedSessions.delete(id)) {
      clearPendingSentRequests(id)
    } else {
      releaseSentRequests(id)
    }
  })
  ctx.on?.('agent/disposed', ({ agent } = {}) => {
    const id = agent?.id ?? agent?.session?.id
    if (typeof id !== 'string' || id === '') return
    const liveSession = serviceOf(ctx, 'sessions')?.get?.(id) !== undefined
    if (idleUnloadedSessions.has(id) || liveSession) {
      clearPendingSentRequests(id)
    } else {
      releaseSentRequests(id)
    }
  })

  Object.assign(rt, { tagUsage, carryUsageTag, ownRequest })
  installedByRt.set(rt, state)
  return state
}

// Keep one stream listener for cache tracking, model activity and usage metering.
export function attachUsageMeter(rt, hooks) {
  const state = install(rt)
  state.hooks = hooks
  return () => {
    if (state.hooks === hooks) state.hooks = {}
  }
}
