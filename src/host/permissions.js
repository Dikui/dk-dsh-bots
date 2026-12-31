import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { chiefDisallowedDirReason, realBeyondSync } from './hard-red-lines.js'

// Permissions. A Bot's permission preset is its own: kept on the Bot and set on every
// Session it speaks from, so a fresh part or a new group Session keeps it. A group may
// set one preset for all its members there, in place of each member's own, as it may
// set one working folder.
import { activeTasksOf } from './threads.js'

// DSH offers Auto review for the current Session only, so neither a Bot nor a group keeps it.
const SESSION_ONLY = 'auto'
const TERMINAL_WORK_STATUSES = new Set(['done', 'failed', 'stopped', 'stopping', 'cancelled', 'archived'])
const MAX_DELEGATION_HOPS = 16
const CHIEF_ALWAYS_ALLOW_NAME = 'Always allow'
const CHIEF_ALWAYS_ALLOW_DESC = 'Internal delegations inherit this mode; hard red lines still require your approval.'

function isReadOnlyPresetValue(presetsService, value) {
  if (value === 'read-only') return true
  if (typeof value !== 'string' || value === '' || value === SESSION_ONLY || value === 'review') return false
  try { return presetsService?.resolve?.(value)?.sandbox === 'read-only' } catch { return false }
}

function resolveRoomOrBotPreset(presetsService, room, bot, fallback) {
  if (isReadOnlyPresetValue(presetsService, room?.permission)) return room.permission
  if (isReadOnlyPresetValue(presetsService, bot?.permission)) return bot.permission
  if (room?.permission !== undefined && room?.permission !== null) return room.permission
  if (bot?.permission !== undefined && bot?.permission !== null) return bot.permission
  return typeof fallback === 'function' ? fallback() : fallback
}

function isArchivedSessionId(rt, sid) {
  if (typeof sid !== 'string' || sid === '') return false
  return rt?.pastOwners?.has?.(sid) === true
    || Boolean(rt?.state?.switching && Object.hasOwn(rt.state.switching, sid))
}

function isExternalSessionId(rt, sid) {
  if (typeof sid !== 'string' || sid === '') return false
  return rt?.externalOwners?.has?.(sid) === true || rt?.externalPastOwners?.has?.(sid) === true
}

function isExternalWorkRecord(work) {
  if (!work || typeof work !== 'object') return false
  if (work.originKind === 'external' || work.external === true) return true
  const meta = work.meta
  if (meta && typeof meta === 'object') {
    if (meta.externalThreadId !== undefined || meta.externalRole !== undefined || meta.externalRootWorkId !== undefined) return true
  }
  return false
}

function isSafeDelegatedDir(rt, rawDir) {
  if (typeof rawDir !== 'string' || rawDir.trim() === '') return undefined
  const real = realBeyondSync(rawDir)
  if (typeof real !== 'string' || real === '') return undefined
  if (chiefDisallowedDirReason(real, { rt }) !== undefined) return undefined
  return real
}

function collectDelegatedWorkspaceDirs(rt, { workDirs, bot, room, task }) {
  const dirs = []
  const add = raw => {
    const safe = isSafeDelegatedDir(rt, raw)
    if (safe && !dirs.includes(safe)) dirs.push(safe)
  }
  for (const dir of workDirs) add(dir)
  add(task?.workDir)
  add(room?.workDir)
  add(bot?.workDir)
  for (const dir of Array.isArray(room?.extraDirs) ? room.extraDirs : []) add(dir)
  for (const dir of Array.isArray(bot?.extraDirs) ? bot.extraDirs : []) add(dir)
  return dirs
}

// Trace an ordinary Bot session through open coordination-db works/calls (or open
// legacy state.works when coordDb has no row for the session) back to the singleton
// Chief. Fails closed on missing parents, closed calls, terminal/archived works,
// or cycles. Returns `{ external: true }` if ANY reachable edge is external.
function traceChiefDelegation(rt, { sid, owner, botId, mainBotId }) {
  const closedWorks = rt?.state?.closedWorks
  const isClosedId = id => Boolean(id && closedWorks && typeof closedWorks === 'object' && Object.hasOwn(closedWorks, id))
  const db = (() => {
    try {
      const candidate = typeof rt?.existingCoordDb === 'function' ? rt.existingCoordDb() : rt?.coordDb
      return candidate && candidate.isClosed?.() !== true ? candidate : undefined
    } catch { return undefined }
  })()

  if (db) {
    const candidates = []
    const seenCandidates = new Set()
    const pushWork = w => {
      if (!w || typeof w !== 'object' || typeof w.workId !== 'string' || seenCandidates.has(w.workId)) return
      seenCandidates.add(w.workId)
      candidates.push(w)
    }
    try {
      if (owner?.taskId !== undefined) {
        pushWork(db.getWork?.(`task:${owner.taskId}`))
        pushWork(db.getWork?.(owner.taskId))
      }
      const sids = [sid, owner?.ownerSessionId, ...(Array.isArray(owner?.lineageSessionIds) ? owner.lineageSessionIds : [])]
      for (const s of sids) {
        if (typeof s !== 'string' || s === '') continue
        if (typeof db.listWorksBySessionId === 'function') {
          for (const w of db.listWorksBySessionId(s, { activeOnly: false, limit: 20 }) ?? []) pushWork(w)
        } else if (typeof db.getWorkBySessionId === 'function') {
          pushWork(db.getWorkBySessionId(s))
        }
      }
    } catch { return { matched: false, external: false, traced: false } }

    if (candidates.length > 0) {
      // Any external work ever attached to this session isolates the session permanently.
      for (const w of candidates) {
        if (isExternalWorkRecord(w)) return { matched: true, external: true, traced: false }
        if (w.rootWorkId && w.rootWorkId !== w.workId) {
          let root
          try { root = db.getWork?.(w.rootWorkId) } catch { root = undefined }
          if (isExternalWorkRecord(root)) return { matched: true, external: true, traced: false }
        }
      }
      // Prefer active non-foreground delegated works on this session.
      const active = candidates.filter(w =>
        !TERMINAL_WORK_STATUSES.has(w.status)
        && !isClosedId(w.workId)
        && w.kind !== 'foreground'
        && (botId === undefined || w.botId === undefined || w.botId === botId))
      if (active.length === 0) {
        return { matched: true, external: false, traced: false }
      }
      // Walk every active candidate work up to Chief; ANY external edge aborts immediately.
      // Only collect workspaceDir from the leaf active work(s) belonging to this session
      // whose trace succeeds (never inherit ancestor/Chief directories).
      let foundChief
      const collectedDirs = []
      const walk = (start) => {
        const stack = [{ work: start, depth: 0, path: new Set() }]
        let reachedChief
        while (stack.length > 0) {
          const { work, depth, path } = stack.pop()
          if (!work || typeof work.workId !== 'string') return { ok: false, external: false }
          if (depth > MAX_DELEGATION_HOPS) return { ok: false, external: false }
          if (path.has(work.workId)) return { ok: false, external: false }
          if (isExternalWorkRecord(work) || isExternalSessionId(rt, work.sessionId)) {
            return { ok: false, external: true }
          }
          if (TERMINAL_WORK_STATUSES.has(work.status) || isClosedId(work.workId) || isArchivedSessionId(rt, work.sessionId)) {
            return { ok: false, external: false }
          }
          if (work.rootWorkId && work.rootWorkId !== work.workId) {
            let root
            try { root = db.getWork?.(work.rootWorkId) } catch { root = undefined }
            if (isExternalWorkRecord(root)) return { ok: false, external: true }
          }
          if (work.botId === mainBotId && rt?.isMain?.(work.botId) === true) {
            if (isExternalSessionId(rt, work.sessionId)) return { ok: false, external: true }
            reachedChief = reachedChief ?? work.workId
            continue
          }
          const nextPath = new Set(path)
          nextPath.add(work.workId)
          let calls = []
          if (typeof db.listCalls === 'function') {
            try { calls = db.listCalls({ childWorkId: work.workId, limit: 20 }) ?? [] } catch { return { ok: false, external: false } }
          }
          if (calls.length > 0) {
            const openCalls = calls.filter(c => c && c.status === 'open')
            if (openCalls.length === 0) return { ok: false, external: false }
            for (const call of openCalls) {
              let parent
              try { parent = call.parentWorkId ? db.getWork?.(call.parentWorkId) : undefined } catch { parent = undefined }
              if (!parent) return { ok: false, external: false }
              if (isExternalWorkRecord(parent) || isExternalSessionId(rt, parent.sessionId)) {
                return { ok: false, external: true }
              }
              if (isArchivedSessionId(rt, parent.sessionId)) return { ok: false, external: false }
              if (call.callerBotId !== undefined && parent.botId !== undefined && call.callerBotId !== parent.botId) {
                return { ok: false, external: false }
              }
              stack.push({ work: parent, depth: depth + 1, path: nextPath })
            }
            continue
          }
          if (typeof work.parentWorkId === 'string' && work.parentWorkId !== '') {
            let parent
            try { parent = db.getWork?.(work.parentWorkId) } catch { parent = undefined }
            if (!parent) return { ok: false, external: false }
            if (isExternalWorkRecord(parent) || isExternalSessionId(rt, parent.sessionId)) {
              return { ok: false, external: true }
            }
            if (isArchivedSessionId(rt, parent.sessionId)) return { ok: false, external: false }
            stack.push({ work: parent, depth: depth + 1, path: nextPath })
            continue
          }
          // Non-Chief root with no parent or open call: NOT delegated from Chief.
          return { ok: false, external: false }
        }
        return reachedChief ? { ok: true, external: false, rootWorkId: reachedChief } : { ok: false, external: false }
      }
      for (const item of active) {
        const result = walk(item)
        if (result.external) return { matched: true, external: true, traced: false }
        if (result.ok) {
          if (!foundChief) foundChief = result.rootWorkId
          if (item.workspaceDir) collectedDirs.push(item.workspaceDir)
        }
      }
      if (foundChief) {
        return { matched: true, external: false, traced: true, rootWorkId: foundChief, workDirs: collectedDirs }
      }
      return { matched: true, external: false, traced: false }
    }
  }

  // Fallback for legacy/in-memory `rt.state.works` when coordDb has no row for this session.
  const works = rt?.state?.works
  if (works && typeof works === 'object') {
    const entries = Object.entries(works).filter(([, w]) => w && typeof w === 'object')
    const matched = entries.filter(([, w]) => {
      if (botId !== undefined && w.to !== botId) return false
      const toSid = w.toSession ?? w.sessionId
      if (toSid === undefined) return false
      return toSid === sid || (owner?.ownerSessionId !== undefined && toSid === owner.ownerSessionId)
    })
    if (matched.length === 0) return { matched: false, external: false, traced: false }
    for (const [, w] of matched) {
      if (isExternalWorkRecord(w) || isExternalSessionId(rt, w.fromPart) || isExternalSessionId(rt, w.toSession)) {
        return { matched: true, external: true, traced: false }
      }
    }
    const open = matched.filter(([id, w]) => !TERMINAL_WORK_STATUSES.has(w.status) && !isClosedId(id) && !isClosedId(w.id))
    if (open.length === 0) return { matched: true, external: false, traced: false }
    let rootWorkId
    const collectedDirs = []
    for (const [id, start] of open) {
      let curId = id
      let cur = start
      const path = new Set()
      let reached = false
      for (let depth = 0; depth <= MAX_DELEGATION_HOPS; depth += 1) {
        if (!cur || path.has(curId) || TERMINAL_WORK_STATUSES.has(cur.status) || isClosedId(curId) || isClosedId(cur.id)) {
          reached = false
          break
        }
        if (isExternalWorkRecord(cur) || isExternalSessionId(rt, cur.fromPart)) {
          return { matched: true, external: true, traced: false }
        }
        if (isArchivedSessionId(rt, cur.toSession ?? cur.sessionId) || isArchivedSessionId(rt, cur.fromPart)) {
          reached = false
          break
        }
        path.add(curId)
        if (cur.parent) {
          const parentId = cur.parent
          if (isClosedId(parentId)) { reached = false; break }
          const parent = Object.hasOwn(works, parentId) ? works[parentId] : undefined
          if (!parent) { reached = false; break }
          curId = parentId
          cur = parent
          continue
        }
        if (cur.from === mainBotId && rt?.isMain?.(cur.from) === true) {
          reached = true
          rootWorkId = rootWorkId ?? curId
        }
        break
      }
      if (!reached) return { matched: true, external: false, traced: false }
      if (start.workspaceDir) collectedDirs.push(start.workspaceDir)
    }
    if (rootWorkId) return { matched: true, external: false, traced: true, rootWorkId, workDirs: collectedDirs }
  }
  return { matched: false, external: false, traced: false }
}

/**
 * Authoritative effective permission resolver implementing the 4-rule Ticket 05 contract:
 * 1. External entry sessions & descendants stay strictly isolated on targetBot's static preset.
 * 2. Explicit 'read-only' on room or targetBot never escalates writes via delegation.
 * 3. Active internal delegation traceable to singleton Chief inherits Chief's current preset
 *    (fail-closed on terminal, archived, missing parent, closed call, or cycle).
 * 4. Otherwise returns targetBot/room static preset.
 */
export function resolveEffectivePermission(rt, { sessionId, botId, roomId, owner, agent } = {}) {
  const sid = sessionId ?? owner?.ownerSessionId ?? owner?.sessionId ?? agent?.session?.id ?? agent?.id
  const group = sid !== undefined ? rt?.groupOwners?.get?.(sid) : undefined
  const taskOwner = sid !== undefined ? rt?.taskOwners?.get?.(sid) : undefined
  const resolvedBotId = botId ?? owner?.botId ?? group?.botId ?? taskOwner?.botId ?? (sid !== undefined ? rt?.chatOwners?.get?.(sid) : undefined) ?? (sid !== undefined ? rt?.selfOf?.(sid) : undefined)
  const resolvedRoomId = roomId ?? owner?.roomId ?? group?.roomId ?? taskOwner?.roomId
  const bot = resolvedBotId !== undefined ? rt?.botOf?.(resolvedBotId) : undefined
  const room = resolvedRoomId !== undefined ? rt?.roomOf?.(resolvedRoomId) : undefined
  const task = sid !== undefined ? rt?.taskBySession?.(sid)?.task : undefined
  const presets = rt?.ctx?.get?.('permissionPresets')
  const staticPresetOf = () => {
    const explicit = resolveRoomOrBotPreset(presets, room, bot, undefined)
    if (explicit !== undefined && explicit !== null && explicit !== '') return explicit
    if (presets !== undefined) {
      try {
        const options = presets.catalog?.()?.options?.filter(option => ![SESSION_ONLY, 'review'].includes(option.value)) ?? []
        for (const mode of ['workspace-write', 'read-only']) {
          for (const { value } of options) {
            const spec = presets.resolve(value)
            if (spec?.sandbox === mode && spec.approval === 'ask') return value
          }
        }
      } catch { /* fall through */ }
    }
    return undefined
  }
  const isReadOnlyPreset = value => isReadOnlyPresetValue(presets, value)
  const staticPreset = staticPresetOf()

  // Rule 1: External sessions and descendants never inherit Chief.
  const lineage = [sid, owner?.sessionId, owner?.ownerSessionId, ...(Array.isArray(owner?.lineageSessionIds) ? owner.lineageSessionIds : [])]
  if (owner?.external === true || owner?.externalPast === true || lineage.some(s => isExternalSessionId(rt, s))) {
    return { permission: staticPreset, inheritedFromChief: false, authorizedDelegation: false, external: true, source: 'external' }
  }

  // Rule 2: Explicit read-only on room or target Bot never escalates writes.
  if (isReadOnlyPreset(room?.permission) || isReadOnlyPreset(bot?.permission)) {
    return { permission: 'read-only', inheritedFromChief: false, authorizedDelegation: false, external: false, source: 'read-only' }
  }

  const archived = owner?.archived === true
    || (sid !== undefined && rt?.pastOwners?.has?.(sid) === true)
    || (sid !== undefined && rt?.state?.switching && Object.hasOwn(rt.state.switching, sid))
    || (task?.status !== undefined && TERMINAL_WORK_STATUSES.has(task.status))

  const mainBotId = rt?.state?.mainBotIds?.[0]
  const hasChief = typeof mainBotId === 'string' && mainBotId !== '' && rt?.isMain?.(mainBotId) === true
  const chief = hasChief ? rt?.botOf?.(mainBotId) : undefined

  if (hasChief && resolvedBotId === mainBotId) {
    return { permission: staticPreset, inheritedFromChief: false, authorizedDelegation: false, external: false, isChief: true, source: 'chief-self' }
  }

  // Trace lineage even when archived so external descendants still resolve external: true.
  if (hasChief && chief && resolvedBotId !== undefined) {
    const trace = traceChiefDelegation(rt, { sid, owner, botId: resolvedBotId, mainBotId })
    if (trace.external) {
      return { permission: staticPreset, inheritedFromChief: false, authorizedDelegation: false, external: true, source: 'external' }
    }
    if (!archived && trace.traced) {
      const chiefPerm = (typeof chief.permission === 'string' && chief.permission !== '')
        ? chief.permission
        : staticPreset
      const workspaceDirs = collectDelegatedWorkspaceDirs(rt, { workDirs: trace.workDirs ?? [], bot, room, task })
      return {
        permission: chiefPerm,
        inheritedFromChief: true,
        authorizedDelegation: true,
        external: false,
        chiefId: mainBotId,
        rootWorkId: trace.rootWorkId,
        workspaceDirs,
        source: 'chief-delegation',
      }
    }
  }

  // Rule 4: Ordinary Bot own static preset (fail-closed if archived or untraced).
  return {
    permission: staticPreset,
    inheritedFromChief: false,
    authorizedDelegation: false,
    external: false,
    ...(archived ? { archived: true } : {}),
    source: archived ? 'archived' : 'own-preset',
  }
}

export function install(rt) {
  const { ctx } = rt

  const presets = () => ctx.get?.('permissionPresets')
  const reviewAvailable = () => Boolean(ctx.get?.('approval')?.setPolicy && ctx.get?.('sandboxPolicy'))

  // Resolve the bundle, not its display name or the native profile default.
  function botDefault() {
    const service = presets()
    const options = service.catalog().options.filter(option => ![SESSION_ONLY, 'review'].includes(option.value))
    for (const mode of ['workspace-write', 'read-only']) {
      for (const { value } of options) {
        const spec = service.resolve(value)
        if (spec?.sandbox === mode && spec.approval === 'ask') return value
      }
    }
    throw new Error('Bots require a workspace-write or read-only permission preset with approval enabled.')
  }

  function isFullAccessPreset(service, value) {
    if (value === 'danger-full-access') return true
    if (value === SESSION_ONLY || value === 'review') return false
    try { return service?.resolve?.(value)?.sandbox === 'danger-full-access' } catch { return false }
  }

  function permissionCatalog(botId) {
    const service = presets()
    if (service === undefined) return undefined
    const { options } = service.catalog()
    const defaultPreset = botDefault()
    const isChief = botId !== undefined && rt.isMain?.(botId) === true
    const choices = options.filter(option => option.value !== SESSION_ONLY && option.value !== 'review' && !isFullAccessPreset(service, option.value))
    if (reviewAvailable()) choices.push({ value: 'review', name: 'Review for me', description: 'Workspace sandbox with model review; uncertain decisions come back to you.' })
    if (isChief) {
      const fullOption = options.find(option => option.value === 'danger-full-access')
      if (fullOption !== undefined) {
        choices.push({ ...fullOption, name: CHIEF_ALWAYS_ALLOW_NAME, description: CHIEF_ALWAYS_ALLOW_DESC })
      }
    }
    return { options: choices, defaultPreset }
  }

  const roomOfSession = sessionId => rt.roomOf(rt.groupOwners.get(sessionId)?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId)
  const stagedSessions = new WeakMap()

  // `name` may be a function: it is read once the agent resolves, so a change asked
  // for while the resolve ran wins over the one still being applied.
  async function preparePreset(sessionId, name, restartCli) {
    const agent = await rt.resolveAgent(sessionId)
    if (restartCli && (typeof name === 'function' ? name() : name)) await rt.closeLocalAgentSession?.(sessionId, 'the permission mode changed')
    return (wanted = typeof name === 'function' ? name() : name, clearPolicy = true) =>
      writePreset(agent, sessionId, wanted, clearPolicy)
  }

  function writePreset(agent, sessionId, wanted, clearPolicy) {
    if (wanted) {
      if (wanted === 'review') {
        if (!reviewAvailable()) throw new Error('Approval review is unavailable in this DeepSeek Harness')
        setSandboxMode(agent.session, 'workspace-write')
        ctx.get('approval').setPolicy(agent, 'ask')
      } else presets().set(agent.session, wanted)
      if (clearPolicy && rt.state?.approvalPolicies) delete rt.state.approvalPolicies[sessionId]
      if (clearPolicy && rt.state?.delegationSandboxes) delete rt.state.delegationSandboxes[sessionId]
    }
    return wanted
  }

  async function setPreset(sessionId, name, restartCli = false) {
    return (await preparePreset(sessionId, name, restartCli))()
  }

  // Sets the preset on one of the Bot's Sessions: explicit read-only on either room or Bot
  // always wins; otherwise its group's there, else its own, else the Bot default. `room` is
  // for a group Session not indexed yet. Returns the preset it set, or undefined when it set none.
  async function applyPermission(bot, sessionId, room = roomOfSession(sessionId)) {
    stagedSessions.get(bot)?.sessions.set(sessionId, room)
    const name = () => resolveRoomOrBotPreset(presets(), room, bot, botDefault)
    if (presets() !== undefined) return setPreset(sessionId, name)
    if (rt.state?.approvalPolicies?.[sessionId] !== undefined) await applyReviewPolicy(await rt.resolveAgent(sessionId))
  }

  function checkPreset(name, whose, { botId } = {}) {
    const service = presets()
    if (service === undefined) throw new Error('Permissions are not available in this DeepSeek Harness')
    const wanted = String(name ?? '').trim()
    if (wanted === SESSION_ONLY) throw new Error(`Auto review applies to one Session only and cannot be ${whose} permission`)
    if (wanted === 'review') {
      if (!reviewAvailable()) throw new Error('Approval review is unavailable in this DeepSeek Harness')
    } else {
      const spec = service.resolve(wanted)
      const chiefAllowed = whose === 'a Bot\'s' && botId !== undefined && rt.isMain?.(botId) === true && wanted === 'danger-full-access'
      if (!chiefAllowed && (wanted === 'danger-full-access' || spec?.sandbox === 'danger-full-access')) {
        throw new Error(`Full access (danger-full-access) is not available for Bots and cannot be ${whose} permission`)
      }
    }
    return wanted
  }

  // When Chief switches permission, cancel stale reviews across active sessions and
  // immediately re-apply live policy on active ordinary-Bot delegation sessions.
  function syncDelegatedSessions(chiefId) {
    rt.cancelApprovalReviews?.()
    const agents = ctx.get?.('agents')
    if (typeof agents?.list !== 'function') return
    for (const agent of agents.list()) {
      const sid = agent?.session?.id ?? agent?.id
      if (!sid) continue
      const owner = directOwnerOf(sid)
      if (!owner || owner.external === true || owner.bot?.id === chiefId) continue
      void applyReviewPolicy(agent).catch(error => rt.warn?.('ds-bot: delegated permission sync failed for %s: %s', sid, error))
    }
  }

  // Per Bot, requests are numbered and the last preset an apply actually set is
  // tracked: only the newest request may roll the field back, and then to that
  // applied value, never to a value a request had only asked for.
  const requests = new Map()
  const roomRequests = new WeakMap()

  async function setPermission(bot, name, prepareOnly = false) {
    const wanted = checkPreset(name, 'a Bot\'s', { botId: bot?.id })
    const request = requests.get(bot.id) ?? { seq: 0, issued: 0, applied: bot.permission }
    const mine = ++request.issued
    if (!prepareOnly) request.seq = mine
    requests.set(bot.id, request)
    // The Bot's own chat may have background parts opened while it was busy: a stricter
    // preset must reach those live Sessions too, or the user would think it applied.
    // Group tasks follow their group's permission below (inheriting bot.permission if unset).
    const own = () => [
      rt.chatOf(bot.id),
      ...activeTasksOf(bot).filter(task => task.roomId === undefined).map(task => task.sessionId),
      ...(rt.liveExternalSessionIds?.(bot.id) ?? []),
    ].filter((sessionId, index, list) => sessionId !== undefined && list.indexOf(sessionId) === index)
    const groupSessions = () => [
      ...rt.groupSessionsOf(bot.id),
      ...activeTasksOf(bot).filter(task => task.roomId !== undefined).map(task => task.sessionId),
    ].filter((sessionId, index, list) => sessionId !== undefined && list.indexOf(sessionId) === index)
    const cancelReviews = () => {
      rt.cancelApprovalReviews?.({ botId: bot.id })
      for (const sessionId of rt.groupSessionsOf(bot.id)) {
        const room = roomOfSession(sessionId)
        if (room && !room.permission) rt.cancelApprovalReviews?.({ botId: bot.id, roomId: room.id })
      }
    }
    if (prepareOnly) {
      // New parts can initialize their preset before their current Session pointer is published.
      const starting = stagedSessions.get(bot) ?? { edits: 0, sessions: new Map() }
      stagedSessions.set(bot, starting)
      starting.edits++
      const ready = new Map()
      const sessionKinds = () => {
        const sessions = new Map(own().map(id => [id, false]))
        const groups = new Map(groupSessions().map(id => [id, roomOfSession(id)]))
        for (const [id, room] of starting.sessions) {
          if (groups.has(id) || sessions.has(id)) continue
          if (room === undefined) sessions.set(id, false)
          else if (rt.roomOf(room.id) === room) groups.set(id, room)
        }
        for (const [id, room] of groups) {
          if (!sessions.has(id) && (room?.permission === undefined || isReadOnlyPresetValue(presets(), wanted) || isReadOnlyPresetValue(presets(), bot.permission))) {
            sessions.set(id, true)
          }
        }
        return sessions
      }
      const prepare = async (id, group) => {
        let write
        try {
          write = await preparePreset(id, () => (group ? resolveRoomOrBotPreset(presets(), roomOfSession(id), { permission: wanted }, wanted) : wanted))
        } catch (error) {
          if (!group) throw error
          rt.warn('ds-bot: permission for %s in a group not applied: %s', bot.name, error)
        }
        ready.set(id, { id, group, write })
      }
      const checkRequest = () => {
        if (request.seq > mine) throw new Error('The permission changed while editing the Bot. Try again.')
      }
      const refresh = async () => {
        checkRequest()
        for (const [id, group] of sessionKinds()) {
          if (ready.get(id)?.group !== group) await prepare(id, group)
        }
      }
      let appliedDone = false
      let rolledBack = false
      let appliedEntries = []
      let currentIds = []
      let savedPolicies = []
      let appliedFallback
      let prevApplied
      let hadPrevApplied = false
      let prevSeq
      let prevBotPerm = { present: false }
      const apply = () => {
        checkRequest()
        const current = sessionKinds()
        if ([...current].some(([id, group]) => ready.get(id)?.group !== group)) return undefined
        const applied = []
        prevApplied = request.applied
        hadPrevApplied = Object.hasOwn(request, 'applied')
        prevSeq = request.seq
        prevBotPerm = Object.hasOwn(bot, 'permission')
          ? { present: true, value: bot.permission }
          : { present: false }
        try {
          for (const id of current.keys()) {
            const entry = ready.get(id)
            if (entry.write === undefined) continue
            applied.push(entry)
            try {
              const target = entry.group ? resolveRoomOrBotPreset(presets(), roomOfSession(id), { permission: wanted }, wanted) : wanted
              entry.write(target, false)
            } catch (error) {
              if (!entry.group) throw error
              rt.warn('ds-bot: permission for %s in a group not applied: %s', bot.name, error)
              applied.pop()
            }
          }
        } catch (error) {
          const fallback = request.applied ?? botDefault()
          for (const { id, write } of applied) {
            try {
              write(resolveRoomOrBotPreset(presets(), roomOfSession(id), { permission: fallback }, fallback), false)
            } catch (restoreError) {
              rt.warn('ds-bot: permission for %s not restored: %s', bot.name, restoreError)
            }
          }
          throw error
        }
        savedPolicies = []
        for (const { id } of applied) {
          if (rt.state?.approvalPolicies) {
            savedPolicies.push([id, Object.hasOwn(rt.state.approvalPolicies, id), rt.state.approvalPolicies[id]])
            delete rt.state.approvalPolicies[id]
          }
          if (rt.state?.delegationSandboxes) delete rt.state.delegationSandboxes[id]
        }
        appliedEntries = applied
        currentIds = [...current.keys()]
        appliedFallback = request.applied
        cancelReviews()
        bot.permission = wanted
        request.applied = wanted
        request.seq = mine
        appliedDone = true
        return true
      }
      const finish = () => {
        if (!appliedDone || rolledBack) return Promise.resolve()
        if (rt.isMain?.(bot.id)) syncDelegatedSessions(bot.id)
        return Promise.all(currentIds.map(async id => {
          try {
            await rt.closeLocalAgentSession?.(id, 'the permission mode changed')
          } catch (error) {
            rt.warn('ds-bot: local Session for %s not restarted: %s', bot.name, error)
          }
        }))
      }
      const rollback = () => {
        if (!appliedDone || rolledBack) return
        rolledBack = true
        if (request.seq !== mine) return
        const rollbackFallback = appliedFallback ?? botDefault()
        for (const { id, write } of appliedEntries) {
          try {
            write(resolveRoomOrBotPreset(presets(), roomOfSession(id), { permission: rollbackFallback }, rollbackFallback), false)
          } catch (restoreError) {
            rt.warn('ds-bot: permission for %s not restored: %s', bot.name, restoreError)
          }
        }
        if (rt.state?.approvalPolicies) {
          for (const [id, hadOwn, value] of savedPolicies) {
            if (hadOwn) rt.state.approvalPolicies[id] = value
            else delete rt.state.approvalPolicies[id]
          }
        }
        request.seq = prevSeq
        if (hadPrevApplied) request.applied = prevApplied
        else delete request.applied
        if (prevBotPerm.present) bot.permission = prevBotPerm.value
        else delete bot.permission
      }
      const dispose = () => {
        if (--starting.edits === 0) stagedSessions.delete(bot)
      }
      return { refresh, apply, finish, rollback, dispose }
    }
    // Only the non-staged edit can write after yielding; preserve newer room requests there.
    const groupRequests = new Map(groupSessions().map(id => [id, roomRequests.get(roomOfSession(id))]))
    // The preset is written before its first await: a request still being applied
    // then reads the one asked for last.
    cancelReviews()
    bot.permission = wanted
    // The preset for one Session is read once its agent resolves: undefined once a
    // newer request exists, so a superseded request writes no more Sessions — every
    // Session the Bot has ends at the value the newest request actually applied.
    const applyTo = (sessionId, room = roomOfSession(sessionId)) => {
      const groupRequest = groupRequests.get(sessionId)
      return setPreset(sessionId, () => {
        if (request.seq !== mine) return undefined
        if (room && roomRequests.get(room) !== groupRequest) return undefined
        if (!room) return bot.permission
        if (room.permission && !isReadOnlyPresetValue(presets(), bot.permission) && !isReadOnlyPresetValue(presets(), request.applied)) {
          return undefined
        }
        return resolveRoomOrBotPreset(presets(), room, bot, botDefault)
      }, true)
    }
    const groups = async (warnFail) => {
      for (const sessionId of groupSessions()) {
        if (request.seq !== mine) break
        const room = roomOfSession(sessionId)
        if (room?.permission && !isReadOnlyPresetValue(presets(), wanted) && !isReadOnlyPresetValue(presets(), request.applied)) continue
        await applyTo(sessionId, room).catch(warnFail)
      }
    }
    try {
      let applied
      for (const sessionId of own()) {
        if (request.seq !== mine) break
        applied = await applyTo(sessionId)
      }
      if (applied !== undefined) request.applied = applied
    } catch (error) {
      if (request.seq === mine) {
        // A change that fails halfway leaves Sessions on the preset it asked for: the
        // preset goes back on every one of them, including when the Bot had none before,
        // where it is the default that Bot ran on. Rolling only the field back would tell
        // the user the Bot is strict again while a part still runs wider.
        if (request.applied === undefined) delete bot.permission
        else bot.permission = request.applied
        const fallback = request.applied ?? botDefault()
        const warnFail = error => rt.warn('ds-bot: permission for %s not restored: %s', bot.name, error)
        // Read through the staleness check, like applyTo: a newer request that applies to
        // a Session while this rollback waits on it must not be written over afterwards.
        const restoreTo = (sessionId) => setPreset(sessionId, () => (request.seq === mine ? resolveRoomOrBotPreset(presets(), roomOfSession(sessionId), { permission: fallback }, fallback) : undefined))
        for (const sessionId of own()) {
          if (request.seq !== mine) break
          await restoreTo(sessionId).catch(warnFail)
        }
        for (const sessionId of groupSessions()) {
          if (request.seq !== mine) break
          const room = roomOfSession(sessionId)
          if (room?.permission && !isReadOnlyPresetValue(presets(), wanted) && !isReadOnlyPresetValue(presets(), fallback)) continue
          await restoreTo(sessionId).catch(warnFail)
        }
      }
      throw error
    }
    await groups(error => rt.warn('ds-bot: permission for %s in a group not applied: %s', bot.name, error))
    if (rt.isMain?.(bot.id)) syncDelegatedSessions(bot.id)
  }

  // A Bot's preset, or null when cleared to the team/host default.
  const cleanBotPermission = (name, botId) => (name === null || name === '' ? null : checkPreset(name, 'a Bot\'s', { botId }))

  // A group's preset, or null when each member uses its own.
  const cleanRoomPermission = name => (name === null || name === '' ? null : checkPreset(name, 'a group\'s'))

  // Members' Sessions in the group change now; a member that has none there yet gets the
  // group's preset when its first turn there makes one. Returns whether it changed.
  async function setRoomPermission(room, name) {
    const wanted = cleanRoomPermission(name) ?? undefined
    if (wanted === room.permission) return false
    const request = {}
    roomRequests.set(room, request)
    rt.cancelApprovalReviews?.({ roomId: room.id })
    if (wanted === undefined) delete room.permission
    else room.permission = wanted
    const service = presets()
    if (service === undefined) return true
    const members = Object.entries(room.sessions ?? {}).map(([id, sessionId]) => ({ id, sessionId, seq: requests.get(id)?.seq }))
    for (const { id: botId, sessionId, seq } of members) {
      if (roomRequests.get(room) !== request) break
      const bot = rt.botOf(botId)
      if (bot === undefined) continue
      // An explicit read-only Bot or room always wins over the other side's preset.
      await setPreset(sessionId, () => roomRequests.get(room) === request
        && (room.permission !== undefined || requests.get(botId)?.seq === seq)
        ? resolveRoomOrBotPreset(presets(), room, bot, botDefault) : undefined, true)
        .catch(error => rt.warn('ds-bot: permission for %s in %s not applied: %s', bot.name, room.name, error))
    }
    for (const botId of room.members ?? []) {
      if (roomRequests.get(room) !== request) break
      const bot = rt.botOf(botId)
      if (bot === undefined) continue
      const seq = requests.get(botId)?.seq
      for (const task of activeTasksOf(bot)) {
        if (roomRequests.get(room) !== request) break
        if (task.roomId !== room.id) continue
        const requested = resolveRoomOrBotPreset(presets(), { permission: wanted }, bot, botDefault)
        const requestedPreset = requested === 'review' ? 'workspace-write' : requested
        const launchPreset = rt.localAgentLaunchPreset?.(task.sessionId)
        // The adapter records the mode the live CLI actually opened with, including
        // the profile default and opens that raced with an earlier settings request.
        const restart = launchPreset === undefined || launchPreset !== requestedPreset
        await setPreset(task.sessionId, () => roomRequests.get(room) === request
          && (room.permission !== undefined || requests.get(botId)?.seq === seq)
          ? resolveRoomOrBotPreset(presets(), room, bot, botDefault) : undefined, restart)
          .catch(error => rt.warn('ds-bot: permission for task %s of %s in %s not applied: %s', task.id, bot.name, room.name, error))
      }
    }
    return true
  }

  async function applyReviewPolicy(agent) {
    const approval = ctx.get?.('approval')
    if (!approval || !rt.state) return
    const sessionId = agent.session?.id ?? agent.id
    let owner
    let id = sessionId
    let header = agent.session?.header
    const seen = new Set()
    while (id !== undefined && seen.size < 16) {
      if (seen.has(id)) break
      seen.add(id)
      const ext = rt.externalOwners?.get?.(id)
      const group = rt.groupOwners.get(id)
      const task = rt.taskOwners?.get(id)
      const bot = rt.botOf(ext?.botId ?? group?.botId ?? task?.botId ?? rt.chatOwners?.get(id))
      if (bot) {
        owner = { id, bot, room: ext ? undefined : rt.roomOf(group?.roomId ?? task?.roomId), external: Boolean(ext) }
        break
      }
      const parent = header?.parentSession
      if (!parent || header?.origin !== 'subagent') break
      id = parent
      header = rt.readSessionHeader !== undefined
        ? await rt.readSessionHeader(parent).catch(() => undefined)
        : (await rt.resolveAgent(parent).catch(() => undefined))?.session?.header
    }
    if (!owner) return
    const effective = resolveEffectivePermission(rt, {
      sessionId,
      botId: owner.bot.id,
      roomId: owner.room?.id,
      owner: { sessionId, ownerSessionId: owner.id, botId: owner.bot.id, roomId: owner.room?.id, external: owner.external },
      agent,
    })
    const wanted = effective.permission
    const saved = rt.state.approvalPolicies ??= {}
    const delegatedSandboxes = rt.state.delegationSandboxes
    if (wanted === 'danger-full-access' && effective.inheritedFromChief === true) {
      // Keep the DSH file sandbox confined to `workspace-write` (execution-boundary
      // rejects `danger-full-access` sandboxes) and keep approval policy at `'ask'`
      // (DSH's ApprovalService auto-rejects `'never'` before our hooks see it).
      // Routine authorized actions are auto-allowed in `approvals.js` after hard red lines.
      const mode = ctx.get?.('sandboxPolicy')?.resolve?.({ session: agent.session })?.mode
      if (mode === 'read-only' && owner.id !== sessionId) return
      const sandboxes = rt.state.delegationSandboxes ??= {}
      if (!Object.hasOwn(sandboxes, sessionId) && typeof mode === 'string' && mode !== 'workspace-write') {
        sandboxes[sessionId] = mode
      }
      if (mode !== 'workspace-write') setSandboxMode(agent.session, 'workspace-write')
      if (approval.overrideOf?.(agent.session) === 'never') {
        if (!Object.hasOwn(saved, sessionId)) saved[sessionId] = 'never'
        approval.setPolicy(agent, 'ask')
      }
    } else if (isReadOnlyPresetValue(presets(), wanted)) {
      if (delegatedSandboxes && Object.hasOwn(delegatedSandboxes, sessionId)) delete delegatedSandboxes[sessionId]
      const mode = ctx.get?.('sandboxPolicy')?.resolve?.({ session: agent.session })?.mode
      if (mode !== undefined && mode !== 'read-only') setSandboxMode(agent.session, 'read-only')
      if (Object.hasOwn(saved, sessionId)) {
        approval.setPolicy(agent, saved[sessionId])
        delete saved[sessionId]
      }
    } else if (wanted === 'review') {
      if (!reviewAvailable()) throw new Error('Approval review is unavailable in this DeepSeek Harness')
      if (delegatedSandboxes && Object.hasOwn(delegatedSandboxes, sessionId)) delete delegatedSandboxes[sessionId]
      const mode = ctx.get('sandboxPolicy').resolve({ session: agent.session }).mode
      // Child Sessions keep a narrower sandbox; a full-access child is capped at workspace.
      if (mode !== 'workspace-write' && (owner.id === sessionId || mode !== 'read-only')) setSandboxMode(agent.session, 'workspace-write')
      if (owner.id !== sessionId && !Object.hasOwn(saved, sessionId)) {
        const override = approval.overrideOf(agent.session)
        // DSH exposes no public way to remove a temporary override. An inherited
        // policy must stay inherited; only an explicit override can be restored.
        if (override === undefined) return
        saved[sessionId] = override
      }
      approval.setPolicy(agent, 'ask')
    } else {
      let restoredSandbox = false
      if (delegatedSandboxes && Object.hasOwn(delegatedSandboxes, sessionId)) {
        const prevMode = delegatedSandboxes[sessionId]
        delete delegatedSandboxes[sessionId]
        if (typeof prevMode === 'string') {
          setSandboxMode(agent.session, prevMode)
          restoredSandbox = true
        }
      }
      if (Object.hasOwn(saved, sessionId)) {
        approval.setPolicy(agent, saved[sessionId])
        delete saved[sessionId]
      } else if (restoredSandbox && approval.overrideOf?.(agent.session) === 'never') {
        approval.setPolicy(agent, 'ask')
      }
      // An existing session may predate this fork or have been initialized by
      // DSH before its Bot owner was recorded. Never rely on the profile default.
      const service = presets()
      const staticWanted = owner.room?.permission ?? owner.bot.permission
      if (owner.id === sessionId && staticWanted === undefined && effective.inheritedFromChief !== true && service?.current) {
        const current = service.current(agent.session)
        const fallback = botDefault()
        if (current !== fallback) {
          if (ctx.get?.('sandboxPolicy')?.resolve({ session: agent.session })?.mode === 'read-only') approval.setPolicy(agent, 'ask')
          else service.set(agent.session, fallback)
        }
      }
    }
  }
  ctx.on?.('tools/pre-execute', async (exec, next) => {
    await applyReviewPolicy(exec.agent)
    return next()
  }, { prepend: true })

  function hasOpenTurn(session) {
    const agents = ctx.get?.('agents')
    if (typeof agents?.turnBoundaryOf === 'function') {
      try {
        const seq = agents.turnBoundaryOf(session)?.openTurnStartSeq
        const floor = typeof session?.firstLiveSeq === 'number' ? session.firstLiveSeq : 0
        return typeof seq === 'number'
          && seq >= floor
          && (typeof session?.isOwnSeq !== 'function' || session.isOwnSeq(seq))
      } catch {
        return false
      }
    }
    // Real DSH Sessions without AgentRegistry (e.g. unloaded or partial runtime) fail
    // closed instead of falling back to deprecated synchronous `session.eventAt()`.
    if (typeof session?.isOwnSeq === 'function') return false
    // Lightweight unit-test stubs without AgentRegistry or a Session event log pass.
    return true
  }

  function configuredPermissionOf(room, bot) {
    const explicit = room?.permission ?? bot?.permission
    if (explicit !== undefined) return explicit
    const service = presets()
    if (service !== undefined) {
      try {
        return service.catalog?.()?.defaultPreset ?? null
      } catch {
        return null
      }
    }
    return undefined
  }

  function directOwnerOf(id) {
    if (id === undefined) return undefined
    const ext = rt.externalOwners?.get?.(id)
    if (ext !== undefined) {
      const bot = ext.botId === undefined ? undefined : rt.botOf?.(ext.botId)
      if (bot !== undefined) return { room: undefined, bot, external: true }
    }
    const extPast = rt.externalPastOwners?.get?.(id)
    if (extPast !== undefined) {
      const bot = extPast.botId === undefined ? undefined : rt.botOf?.(extPast.botId)
      if (bot !== undefined) return { room: undefined, bot, external: true, archived: true }
    }
    const group = rt.groupOwners?.get(id)
    const task = rt.taskOwners?.get(id)
    const past = rt.pastOwners?.get(id)
    const switching = rt.state?.switching && Object.hasOwn(rt.state.switching, id) ? rt.state.switching[id] : undefined
    const roomId = group?.roomId ?? task?.roomId ?? past?.roomId ?? switching?.roomId
    const botId = group?.botId ?? task?.botId ?? rt.chatOwners?.get(id) ?? past?.botId ?? switching?.botId
    const room = roomId === undefined ? undefined : rt.roomOf?.(roomId)
    const bot = botId === undefined ? undefined : rt.botOf?.(botId)
    if (room !== undefined || bot !== undefined) return { room, bot }
    return undefined
  }

  function isDelegatedSubagent(agent, session) {
    return session?.header?.origin === 'subagent'
      || (session?.header?.delegationDepth ?? 0) > 0
      || (agent?.options?.subagentDepth ?? 0) > 0
  }

  function sessionHasFullAccessKnobs(session) {
    const policy = ctx.get?.('sandboxPolicy')
    if (policy !== undefined) {
      try {
        if (policy.resolve?.({ session })?.mode !== 'danger-full-access') return false
      } catch {
        return false
      }
    }
    const service = presets()
    if (service !== undefined) {
      try {
        if (service.current?.(session) !== 'danger-full-access') return false
        if (typeof service.resolve !== 'function') return false
        const spec = service.resolve('danger-full-access')
        if (spec?.sandbox !== 'danger-full-access' || spec?.approval !== 'never') return false
      } catch {
        return false
      }
      return true
    }
    if (policy === undefined) return false
    const approval = ctx.get?.('approval')
    if (approval === undefined) return false
    try {
      const override = typeof approval.overrideOf === 'function' ? approval.overrideOf(session) : undefined
      const effective = override ?? approval.config?.policy
      return effective === 'never'
    } catch {
      return false
    }
  }

  // True only when this Session runs under Full access (`danger-full-access` +
  // `approval: 'never'`) inside an active turn, never during read-only scheduled check
  // scripts. Non-subagent sessions (including user forks) have live user-controlled
  // knobs; delegated subagents carry creation-time pinned knobs (`approval: 'never'`),
  // so they must resolve back to a live Full-access owner/root and fail closed if the
  // parent chain is unresolvable or offline.
  function isFullAccessSession(agent) {
    if (rt.inScheduledCheck?.()) return false
    const session = agent?.session
    if (session === undefined) return false
    if (!hasOpenTurn(session)) return false

    const sid = session.id ?? agent?.id
    const directOwner = directOwnerOf(sid)
    if (directOwner !== undefined) {
      const effective = resolveEffectivePermission(rt, {
        sessionId: sid,
        botId: directOwner.bot?.id,
        roomId: directOwner.room?.id,
        owner: { sessionId: sid, ownerSessionId: sid, botId: directOwner.bot?.id, roomId: directOwner.room?.id, external: directOwner.external, archived: directOwner.archived },
        agent,
      })
      if (effective.external === true || effective.permission === 'read-only') return false
      if (effective.inheritedFromChief === true && effective.permission === 'danger-full-access') {
        const mode = (() => {
          try { return ctx.get?.('sandboxPolicy')?.resolve?.({ session })?.mode } catch { return undefined }
        })()
        return mode !== 'read-only'
      }
      if (!sessionHasFullAccessKnobs(session)) return false
      if (!isDelegatedSubagent(agent, session)) {
        const configured = configuredPermissionOf(directOwner.room, directOwner.bot)
        if (configured !== undefined && configured !== 'danger-full-access') return false
        return true
      }
    }

    if (directOwner === undefined && !isDelegatedSubagent(agent, session)) {
      return sessionHasFullAccessKnobs(session)
    }

    // Delegated subagent: walk parentSession through active/past/switching Bot or Room
    // owners, or live Classic/user root sessions. A parent inheriting Chief's Always allow
    // stays confined to workspace-write (not read-only); non-inherited chains require the
    // native danger-full-access knobs. Any unresolved or offline link fails closed.
    const selfMode = (() => {
      try { return ctx.get?.('sandboxPolicy')?.resolve?.({ session })?.mode } catch { return undefined }
    })()
    const hasNativeFullKnobs = sessionHasFullAccessKnobs(session)
    let id = session.header?.parentSession
    const agents = ctx.get?.('agents')
    const seen = new Set(sid === undefined ? [] : [sid])
    while (id !== undefined && seen.size < 16) {
      if (seen.has(id)) return false
      seen.add(id)
      const owner = directOwnerOf(id)
      if (owner !== undefined) {
        if (owner.external === true) return false
        const effParent = resolveEffectivePermission(rt, {
          sessionId: id,
          botId: owner.bot?.id,
          roomId: owner.room?.id,
          owner: { sessionId: id, ownerSessionId: id, botId: owner.bot?.id, roomId: owner.room?.id, external: owner.external, archived: owner.archived },
        })
        if (effParent.external === true || effParent.permission === 'read-only') return false
        if (effParent.inheritedFromChief === true && effParent.permission === 'danger-full-access') {
          return selfMode !== 'read-only'
        }
        if (!hasNativeFullKnobs) return false
        const configured = configuredPermissionOf(owner.room, owner.bot)
        if (configured !== undefined && configured !== 'danger-full-access') return false
        const ownerSid = owner.room?.sessions?.[owner.bot?.id] ?? owner.bot?.sessionId ?? id
        const ownerAgent = agents?.get?.(ownerSid) ?? agents?.get?.(id)
        if (ownerAgent?.session !== undefined) {
          return sessionHasFullAccessKnobs(ownerAgent.session)
        }
        return configured === 'danger-full-access'
      }
      const parentAgent = agents?.get?.(id)
      if (parentAgent?.session === undefined) return false
      if (!isDelegatedSubagent(parentAgent, parentAgent.session)) {
        return hasNativeFullKnobs && sessionHasFullAccessKnobs(parentAgent.session)
      }
      id = parentAgent.session.header?.parentSession
    }
    return false
  }

  const forgetBotPermissions = botId => requests.delete(botId)

  const prepareBotPermission = (bot, name) => setPermission(bot, name, true)
  const effectivePermission = target => resolveEffectivePermission(rt, target)
  Object.assign(rt, { permissionCatalog, applyPermission, setPermission, prepareBotPermission, cleanBotPermission, cleanRoomPermission, setRoomPermission, forgetBotPermissions, applyReviewPolicy, isFullAccessSession, resolveEffectivePermission: effectivePermission })
}
