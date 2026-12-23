// Unified session and Bot identity resolution for DS Bot.
// Consolidates ownership indexes (chatOwners, groupOwners, taskOwners, roomOwners,
// pastOwners, roomOf, selfOf, isBotSession, isTeamSession) into one canonical view:
// { kind, botId, roomId, botType, profile }.

export const SESSION_KINDS = Object.freeze(['chat', 'group', 'task', 'relay', 'external', 'past', 'alias', 'none'])
export const BOT_TYPES = Object.freeze(['standard'])
export const SESSION_PROFILES = Object.freeze(['relay', 'task', 'standard'])

const own = (table, key) => (table != null && typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : undefined)
const nonEmpty = value => (typeof value === 'string' && value !== '' ? value : undefined)

const NONE_OWNERSHIP = Object.freeze({ kind: 'none', botId: undefined, roomId: undefined })
const NONE_SESSION = Object.freeze({
  kind: 'none',
  botId: undefined,
  roomId: undefined,
  botType: undefined,
  profile: undefined,
})

function botRecordOf(rt, botId) {
  if (typeof botId !== 'string' || botId === '') return undefined
  return rt?.botOf?.(botId) ?? own(rt?.state?.bots, botId)
}

function roomRecordOf(rt, roomId) {
  if (typeof roomId !== 'string' || roomId === '') return undefined
  const direct = rt?.roomOf?.(roomId)
  if (direct !== undefined) return direct
  const mappedId = rt?.roomOwners?.get?.(roomId)
  if (mappedId !== undefined) return own(rt?.state?.rooms, mappedId)
  const byKey = own(rt?.state?.rooms, roomId)
  if (byKey !== undefined) return byKey
  const rooms = rt?.state?.rooms
  if (rooms && typeof rooms === 'object') {
    for (const candidate of Object.values(rooms)) {
      if (candidate && typeof candidate === 'object' && candidate.id === roomId) return candidate
    }
  }
  return undefined
}

function sessionOfRoom(rt, room) {
  if (room === undefined || room === null) return undefined
  if (typeof rt?.sessionOfRoom === 'function') return rt.sessionOfRoom(room)
  return nonEmpty(room.sessionId) ?? nonEmpty(room.id)
}

/**
 * Resolve a Bot's architectural type.
 * Legacy `external` / `local` isolation classifications have been removed;
 * every Bot record resolves to `'standard'`.
 */
export function resolveBotType(rt, botOrId) {
  const bot = typeof botOrId === 'string' ? botRecordOf(rt, botOrId) : botOrId
  if (!bot || typeof bot !== 'object') return undefined
  return 'standard'
}

/**
 * Resolve raw session ownership `{ kind, botId, roomId }` in O(1) when store maps exist,
 * with fallback for lightweight runtime test doubles.
 */
export function resolveSessionOwnership(rt, sessionId) {
  if (!rt || typeof sessionId !== 'string' || sessionId === '') return NONE_OWNERSHIP

  const hasMaps = rt.chatOwners !== undefined
    || rt.taskOwners !== undefined
    || rt.groupOwners !== undefined
    || rt.roomOwners !== undefined
    || rt.externalOwners !== undefined
    || rt.externalPastOwners !== undefined
    || rt.pastOwners !== undefined

  if (hasMaps) {
    const external = rt.externalOwners?.get?.(sessionId)
    if (external !== undefined) {
      return {
        kind: 'external',
        botId: nonEmpty(external.botId),
        roomId: undefined,
        threadId: nonEmpty(external.threadId),
        externalRole: external.role === 'sub' ? 'sub' : 'root',
        rootWorkId: nonEmpty(external.rootWorkId),
      }
    }
    const task = rt.taskOwners?.get?.(sessionId)
    if (task !== undefined) {
      return { kind: 'task', botId: task.botId, roomId: nonEmpty(task.roomId) }
    }
    const chatBotId = typeof rt.chatOwners?.get === 'function'
      ? rt.chatOwners.get(sessionId)
      : (rt.chatOwners?.has?.(sessionId) === true ? sessionId : undefined)
    if (chatBotId !== undefined) {
      return { kind: 'chat', botId: chatBotId, roomId: undefined }
    }
    const group = rt.groupOwners?.get?.(sessionId)
    if (group !== undefined) {
      return { kind: 'group', botId: group.botId, roomId: nonEmpty(group.roomId) }
    }
    const ownerRoomId = rt.roomOwners?.get?.(sessionId)
    if (ownerRoomId !== undefined) {
      return { kind: 'relay', botId: undefined, roomId: ownerRoomId }
    }
    const past = rt.pastOwners?.get?.(sessionId)
    if (past !== undefined) {
      return { kind: 'past', botId: nonEmpty(past.botId), roomId: nonEmpty(past.roomId) }
    }
    const externalPast = rt.externalPastOwners?.get?.(sessionId)
    if (externalPast !== undefined) {
      return {
        kind: 'past',
        botId: nonEmpty(externalPast.botId),
        roomId: undefined,
        threadId: nonEmpty(externalPast.threadId),
        externalRole: externalPast.role === 'sub' ? 'sub' : 'root',
        rootWorkId: nonEmpty(externalPast.rootWorkId),
      }
    }
    const directRoom = roomRecordOf(rt, sessionId)
    if (directRoom !== undefined) {
      const roomId = nonEmpty(directRoom.id) ?? sessionId
      if (rt.roomOwners === undefined || sessionOfRoom(rt, directRoom) === sessionId) {
        return { kind: 'relay', botId: undefined, roomId }
      }
      return { kind: 'alias', botId: undefined, roomId }
    }
    if (botRecordOf(rt, sessionId) !== undefined) {
      return { kind: 'alias', botId: sessionId, roomId: undefined }
    }
    return NONE_OWNERSHIP
  }

  // Fallback for lightweight test doubles without store ownership maps.
  const room = roomRecordOf(rt, sessionId)
  if (room !== undefined) {
    const roomId = nonEmpty(room.id) ?? sessionId
    if (rt.sessionOfRoom === undefined || sessionOfRoom(rt, room) === sessionId) {
      return { kind: 'relay', botId: undefined, roomId }
    }
    return { kind: 'alias', botId: undefined, roomId }
  }
  if (rt.isBotSession?.(sessionId) === true) {
    const botId = nonEmpty(rt.selfOf?.(sessionId)) ?? (botRecordOf(rt, sessionId) !== undefined ? sessionId : undefined)
    return { kind: 'chat', botId, roomId: undefined }
  }
  const directBot = botRecordOf(rt, sessionId)
  if (directBot !== undefined) {
    const currentSid = nonEmpty(directBot.sessionId) ?? directBot.id
    return { kind: currentSid === sessionId ? 'chat' : 'alias', botId: sessionId, roomId: undefined }
  }
  if (rt.state?.bots && typeof rt.state.bots === 'object') {
    for (const [id, bot] of Object.entries(rt.state.bots)) {
      if (!bot || typeof bot !== 'object') continue
      const botId = nonEmpty(bot.id) ?? id
      if (nonEmpty(bot.sessionId) === sessionId) return { kind: 'chat', botId, roomId: undefined }
      for (const task of Array.isArray(bot.tasks) ? bot.tasks : []) {
        if (nonEmpty(task?.sessionId) === sessionId) {
          return { kind: 'task', botId, roomId: nonEmpty(task?.roomId) }
        }
        if (Array.isArray(task?.segments) && task.segments.some(seg => nonEmpty(seg?.sessionId) === sessionId)) {
          return { kind: 'past', botId, roomId: nonEmpty(task?.roomId) }
        }
      }
      if (Array.isArray(bot.segments) && bot.segments.some(seg => nonEmpty(seg?.sessionId) === sessionId)) {
        return { kind: 'past', botId, roomId: undefined }
      }
    }
  }
  if (rt.state?.rooms && typeof rt.state.rooms === 'object') {
    for (const [id, candidate] of Object.entries(rt.state.rooms)) {
      if (!candidate || typeof candidate !== 'object') continue
      const roomId = nonEmpty(candidate.id) ?? id
      if (sessionOfRoom(rt, candidate) === sessionId) return { kind: 'relay', botId: undefined, roomId }
      for (const [memberId, memberSid] of Object.entries(candidate.sessions ?? {})) {
        if (nonEmpty(memberSid) === sessionId) return { kind: 'group', botId: memberId, roomId }
      }
      if (Array.isArray(candidate.parts) && candidate.parts.some(part => nonEmpty(part?.sessionId) === sessionId)) {
        return { kind: 'past', botId: undefined, roomId }
      }
      for (const [memberId, segments] of Object.entries(candidate.segments ?? {})) {
        if (Array.isArray(segments) && segments.some(seg => nonEmpty(seg?.sessionId) === sessionId)) {
          return { kind: 'past', botId: memberId, roomId }
        }
      }
    }
  }
  if (rt.state?.externalSessions && typeof rt.state.externalSessions === 'object') {
    for (const [key, ext] of Object.entries(rt.state.externalSessions)) {
      if (!ext || typeof ext !== 'object') continue
      const threadId = nonEmpty(ext.threadId) ?? nonEmpty(key)
      const botId = nonEmpty(ext.botId)
      const externalRole = ext.role === 'sub' ? 'sub' : 'root'
      const rootWorkId = nonEmpty(ext.rootWorkId)
      if (nonEmpty(ext.sessionId) === sessionId) {
        return {
          kind: ext.archivedAt == null ? 'external' : 'past',
          botId,
          roomId: undefined,
          threadId,
          externalRole,
          rootWorkId,
        }
      }
      if (Array.isArray(ext.segments) && ext.segments.some(seg => nonEmpty(seg?.sessionId) === sessionId)) {
        return { kind: 'past', botId, roomId: undefined, threadId, externalRole, rootWorkId }
      }
    }
  }
  return NONE_OWNERSHIP
}

/**
 * Enumerate unique live session IDs across Bot chats, group member sessions,
 * room relay sessions, and active external sessions, falling back to `state`
 * when ownership maps are absent.
 */
export function liveSessionIds(rt) {
  if (!rt) return []
  const ids = new Set()
  const hasMaps = rt.chatOwners !== undefined || rt.groupOwners !== undefined || rt.roomOwners !== undefined || rt.externalOwners !== undefined
  if (hasMaps) {
    for (const map of [rt.chatOwners, rt.groupOwners, rt.roomOwners, rt.externalOwners]) {
      if (!map) continue
      const keys = typeof map.keys === 'function' ? map.keys() : map
      for (const id of keys) {
        if (typeof id === 'string' && id !== '') ids.add(id)
      }
    }
    return [...ids]
  }
  if (rt.state?.bots && typeof rt.state.bots === 'object') {
    for (const [id, bot] of Object.entries(rt.state.bots)) {
      if (!bot || typeof bot !== 'object') continue
      const sid = nonEmpty(bot.sessionId) ?? nonEmpty(bot.id) ?? nonEmpty(id)
      if (sid !== undefined) ids.add(sid)
    }
  }
  if (rt.state?.externalSessions && typeof rt.state.externalSessions === 'object') {
    for (const ext of Object.values(rt.state.externalSessions)) {
      if (!ext || typeof ext !== 'object' || ext.archivedAt != null) continue
      const sid = nonEmpty(ext.sessionId)
      if (sid !== undefined) ids.add(sid)
    }
  }
  if (rt.state?.rooms && typeof rt.state.rooms === 'object') {
    for (const room of Object.values(rt.state.rooms)) {
      if (!room || typeof room !== 'object') continue
      const roomSid = sessionOfRoom(rt, room)
      if (roomSid !== undefined) ids.add(roomSid)
      for (const sid of Object.values(room.sessions ?? {})) {
        const clean = nonEmpty(sid)
        if (clean !== undefined) ids.add(clean)
      }
    }
  }
  return [...ids]
}

/**
 * O(1) ownership map size signature for policy change detection.
 */
export function ownershipSignature(rt) {
  return `${rt?.chatOwners?.size ?? 0}:${rt?.groupOwners?.size ?? 0}:${rt?.externalOwners?.size ?? 0}`
}

/**
 * Resolve unified session identity:
 * `{ kind, botId, roomId, botType, profile }`.
 */
export function resolveSession(rt, sessionId) {
  const ownership = resolveSessionOwnership(rt, sessionId)
  if (ownership.kind === 'none') return NONE_SESSION

  const { kind, botId, roomId } = ownership
  const bot = botId !== undefined ? botRecordOf(rt, botId) : undefined

  const botType = bot !== undefined
    ? resolveBotType(rt, bot)
    : (botId !== undefined ? 'standard' : undefined)

  let profile
  if (kind === 'relay' || (kind === 'past' && botId === undefined && roomId !== undefined)) {
    profile = 'relay'
  } else if (kind === 'task') {
    profile = 'task'
  } else {
    profile = 'standard'
  }

  return {
    kind,
    botId,
    roomId,
    botType,
    profile,
    ...(ownership.threadId !== undefined ? { threadId: ownership.threadId } : {}),
    ...(ownership.externalRole !== undefined ? { externalRole: ownership.externalRole } : {}),
    ...(ownership.rootWorkId !== undefined ? { rootWorkId: ownership.rootWorkId } : {}),
  }
}
