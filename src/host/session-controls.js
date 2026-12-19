// Slim session queue view kept for desktop live state (Batch 1 removed the dead
// standalone `session-*` control endpoints and `user-questions/request` bridge).
import { ownsBotJournal, serviceOf } from './services.js'

const OWN_QUEUE_KINDS = new Set(['user', 'schedule', 'user-question-reply'])

function serializeContent(content) {
  if (!Array.isArray(content)) return []
  const out = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      out.push({ type: 'text', text: block.text })
    } else if ((block.type === 'image' || block.type === 'file') && block.attachment !== undefined) {
      out.push({ type: block.type, attachment: block.attachment })
    }
  }
  return out
}

function serializeSource(source) {
  if (!source || typeof source !== 'object') return { kind: 'unknown' }
  return {
    kind: typeof source.kind === 'string' ? source.kind : 'unknown',
    ...(typeof source.rpcId === 'string' ? { rpcId: source.rpcId } : {}),
    ...(typeof source.callId === 'string' ? { callId: source.callId } : {}),
  }
}

function serializeQueueRows(nextTurn, project = message => message) {
  if (!Array.isArray(nextTurn) || nextTurn.length === 0) return []
  const out = []
  for (const queued of nextTurn) {
    if (!queued || typeof queued !== 'object' || typeof queued.id !== 'string') continue
    if (!OWN_QUEUE_KINDS.has(queued.source?.kind)) continue
    const message = project(queued)
    out.push({
      id: message.id,
      content: serializeContent(message.content),
      source: serializeSource(message.source),
    })
  }
  return out
}

export function install(rt) {
  const { ctx } = rt
  const notify = () => { rt.notifyLive?.() }
  const isOwnedSession = sessionId => ownsBotJournal(rt, sessionId)
    || rt.selfOf?.(sessionId) !== undefined
    || rt.chatOwners?.has?.(sessionId) === true
    || rt.roomOf?.(sessionId) !== undefined
    || rt.botOf?.(sessionId) !== undefined

  ctx.on?.('session/event', (session, event) => {
    if (!session?.id || event?.type !== 'agent/inbox/spliced') return
    if (isOwnedSession(session.id)) notify()
  })

  const offProjections = serviceOf(ctx, 'sessionProjections')?.onEventChanged?.((session, changes) => {
    if (!session?.id || !isOwnedSession(session.id) || !changes || typeof changes !== 'object') return
    const keys = Array.isArray(changes) ? changes.map(entry => entry?.key) : Object.keys(changes)
    if (keys.includes('inbox')) notify()
  })

  const queueView = (id, nextTurn) => serializeQueueRows(nextTurn, message => rt.projectPendingMessage(id, message))

  function sessionQueuesView() {
    const queues = {}
    const seen = new Set()
    const agents = serviceOf(ctx, 'agents')?.list?.() ?? []
    for (const agent of agents) {
      const id = agent?.session?.id ?? agent?.id
      if (!id || !isOwnedSession(id)) continue
      seen.add(id)
      const rows = queueView(id, agent.inbox?.nextTurn)
      if (rows.length > 0) queues[id] = rows
    }
    // Check retained non-live sessions with pending durable inbox entries if projections are available.
    const projections = serviceOf(ctx, 'sessionProjections')
    const sessions = serviceOf(ctx, 'sessions')?.list?.() ?? []
    if (projections !== undefined) {
      for (const session of sessions) {
        if (!session?.id || seen.has(session.id) || !isOwnedSession(session.id)) continue
        try {
          const inbox = projections.snapshot(session, ['inbox']).values?.inbox
          const rows = queueView(session.id, inbox?.['next-turn'])
          if (rows.length > 0) queues[session.id] = rows
        } catch { /* ignore unreadable projections */ }
      }
    }
    return queues
  }

  ctx.effect?.(() => () => {
    offProjections?.()
  }, 'ds-bot: session controls')

  Object.assign(rt, {
    userQuestionsView: () => [],
    sessionQueuesView,
    // Kept as no-ops until src/host/feed.js is removed in Batch 3.
    onLocalFeedLost: () => {},
    onLocalFeedConnected: () => {},
  })
}
