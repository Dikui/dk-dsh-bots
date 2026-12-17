// DSH upstream telemetry safeguards (without patching DSH):
// excludes team sessions from official DeepSeek API session-log upload and
// strips `sourceEvent` from OTLP feedback telemetry records for team sessions.
export function install(rt) {
  const { ctx } = rt

  const botOwnsSession = (bot, sessionId) => {
    if (!bot) return false
    if (bot.id === sessionId || rt.chatOf?.(bot.id) === sessionId) return true
    if (Array.isArray(bot.segments) && bot.segments.some(seg => seg?.sessionId === sessionId)) return true
    if (Array.isArray(bot.openParts) && bot.openParts.some(part => part?.sessionId === sessionId
      || (Array.isArray(part?.segments) && part.segments.some(seg => seg?.sessionId === sessionId)))) return true
    if (Array.isArray(bot.tasks) && bot.tasks.some(task => task?.sessionId === sessionId)) return true
    if (Array.isArray(bot.retiredTasks) && bot.retiredTasks.some(task => task?.sessionId === sessionId)) return true
    return false
  }

  const roomHasSession = (room, sessionId) => {
    if (!room || typeof room !== 'object') return false
    if (room.id === sessionId || room.sessionId === sessionId) return true
    if (Array.isArray(room.parts) && room.parts.some(part => part?.sessionId === sessionId)) return true
    for (const value of Object.values(room.sessions ?? {})) {
      if (value === sessionId) return true
    }
    for (const segments of Object.values(room.segments ?? {})) {
      if (Array.isArray(segments) && segments.some(seg => seg?.sessionId === sessionId)) return true
    }
    return false
  }

  const isPrivateRoom = (key, room) => {
    if (!room || typeof room !== 'object') return false
    const roomId = typeof room.id === 'string' && room.id !== '' ? room.id : key
    if (typeof roomId === 'string' && rt.isPrivate?.(roomId) === true) return true
    const members = Array.isArray(room.members) ? room.members : []
    return members.some((id) => {
      if (rt.isPrivate?.(id) === true) return true
      const bot = rt.state?.bots?.[id]
      return bot?.private === true
    })
  }

  const isDirectlyPrivate = (sessionId) => {
    const owner = rt.selfOf?.(sessionId)
    if (owner !== undefined && rt.isPrivate?.(owner)) return true
    for (const bot of Object.values(rt.state?.bots ?? {})) {
      if (bot?.private === true && botOwnsSession(bot, sessionId)) return true
    }
    for (const archive of rt.state?.privateArchives ?? []) {
      if (archive?.id === sessionId) return true
      if (Array.isArray(archive?.sessionIds) && archive.sessionIds.includes(sessionId)) return true
    }
    for (const [key, room] of Object.entries(rt.state?.rooms ?? {})) {
      if (!isPrivateRoom(key, room)) continue
      if (key === sessionId || roomHasSession(room, sessionId)) return true
    }
    return false
  }

  const isDirectlyPublic = (sessionId) => {
    const owner = rt.selfOf?.(sessionId)
    if (owner !== undefined && !rt.isPrivate?.(owner)) return true
    if (rt.roomOf?.(sessionId)) return true
    for (const bot of Object.values(rt.state?.bots ?? {})) {
      if (bot?.private !== true && botOwnsSession(bot, sessionId)) return true
    }
    return false
  }

  // Native sessions must retain the host's own policy, even while Bots are
  // active. Follow child sessions by ID, never by a shared working directory.
  const belongsToTeam = (id, record) => {
    const seen = new Set()
    let current = id
    while (typeof current === 'string' && current && !seen.has(current)) {
      seen.add(current)
      if (rt.isTeamSession?.(current) || isDirectlyPrivate(current) || isDirectlyPublic(current)) return true
      const live = ctx.sessions?.get?.(current)
      current = live ? live.header?.parentSession : seen.size === 1
        ? record?.sourceEvent?.envelope?.parentSession ?? record?.attributes?.['session.parent_id']
        : undefined
    }
    return false
  }

  ctx.inject?.(['sessionLogDeepSeek'], (child) => {
    if (typeof child.sessionLogDeepSeek?.registerExclusion !== 'function') return
    child.sessionLogDeepSeek.registerExclusion(request => belongsToTeam(request?.sessionId, request))
  })

  ctx.on?.('session-telemetry/record', (record, next) => {
    const sid = record?.sourceEvent?.sessionId ?? record?.attributes?.['session.id']
    if (!belongsToTeam(sid, record)) return next()
    return { ...record, sourceEvent: undefined }
  })
}
