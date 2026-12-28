// Zero-import leaf helpers deciding whether persisted `bot.failures[sid]` entries
// belong to protected live sessions or stale external/past sessions eligible for pruning.

const TERMINAL_WORK_STATUSES = ['done', 'failed', 'stopped']

export function isProtectedLiveFailureSession(rt, botId, sid, { busySessionIds, liveMap } = {}) {
  return sid === rt.chatOf?.(botId)
    || rt.groupOwners?.has?.(sid) === true
    || rt.taskOwners?.has?.(sid) === true
    || busySessionIds?.has?.(sid) === true
    || (liveMap ?? rt.live)?.get?.(sid)?.turn !== undefined
    || Object.values(rt.state?.rooms ?? {}).some(room => room?.sessions?.[botId] === sid)
}

export function resolveExternalSessionForFailure(rt, botId, sid) {
  const extOwner = rt.externalOwners?.get?.(sid)
  const extRec = extOwner
    ? rt.state?.externalSessions?.[extOwner.threadId]
    : Object.values(rt.state?.externalSessions ?? {}).find(
      e => e && e.botId === botId && (
        e.sessionId === sid
        || (Array.isArray(e.segments) && e.segments.some(seg => seg?.sessionId === sid))
      ),
    )
  if (!extOwner && !extRec) return undefined
  return { extOwner, extRec }
}

export function shouldPruneStaleFailureSession(rt, botId, sid, failRec, {
  busySessionIds,
  liveMap,
  coordDb,
  requireRecoveryForFailed = false,
  getLatestDoneAt,
} = {}) {
  if (isProtectedLiveFailureSession(rt, botId, sid, { busySessionIds, liveMap })) return false
  if (rt.pastOwners?.has?.(sid) === true || rt.externalPastOwners?.has?.(sid) === true) return true
  const ext = resolveExternalSessionForFailure(rt, botId, sid)
  if (!ext) return false
  const { extOwner, extRec } = ext
  if (extRec?.archivedAt != null) return true
  if (extRec && typeof extRec.sessionId === 'string' && extRec.sessionId !== '' && extRec.sessionId !== sid) return true
  const rootId = extRec?.rootWorkId ?? extOwner?.rootWorkId
  if (!rootId) return false
  const db = coordDb ?? (typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb)
  const rw = db && !db.isClosed?.() ? db.getWork?.(rootId) : undefined
  if (!rw || !TERMINAL_WORK_STATUSES.includes(rw.status)) return false
  if (!requireRecoveryForFailed || rw.status === 'done') return true
  const latestDone = typeof getLatestDoneAt === 'function' ? getLatestDoneAt() : 0
  return latestDone > Number(failRec?.at ?? 0)
}
