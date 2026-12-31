// Store: the saved team (state.json), its migrations, the lock that keeps a second dsh
// host on the same data from writing it, and the indexes that map a Session to the Bot
// or group chat it belongs to.
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { copyFile, mkdir, open as openFile, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { BOT_AGENT_PRESET, LEGACY_THEMES, MAX_EXCHANGES, ROOM_MODES, SECTION_COLORS, SECTION_NAME_MAX, TEXT_KEPT } from './constants.js'
import { replaceFile, syncDir, syncDirRequired } from './files.js'
import { homeLock } from './home-lock.js'
import { workspaceMainDirectory } from './dsh-workspace-compat.js'
import { currentColor, headOf, normalize, unquote } from './text.js'
import { isActiveTask } from './threads.js'
import { AMBIGUOUS_OLD_ROUTES, isLocalAgentRoute, legacyRoute } from './legacy-routes.js'
import { cleanSemver } from '../shared/semver.js'
import { resolveSession as resolveBotSession, resolveSessionOwnership } from './bot-identity.js'
import { bumpBotSessionEpochs, defaultTeamGlobalToolIds, globalToolIds, matchesToolPattern, normalizeDshAccess, pendingDefaultToolIds, planDefaultToolDecisions, readBotToolDefs, withAllBotLocks } from './bot-access-policy.js'
import { CATALOG_SKILLS, LEGACY_CATALOG_PACK } from './catalog-skills.js'
import { DEFAULT_NEW_BOT_DSH_TOOLS } from '../shared/default-dsh-tools.js'
import { LEGACY_SHA256_RE, grantIdentity, isValidGlobalToolGrantValue, parseGrantId } from './grant-records.js'
import { parseMcpToolServer } from './bot-mcp.js'
import { migrateMcpSourceApprovals } from './extension-grants.js'

// A table read that sees only the keys the table holds itself. Ids that come from
// outside (a request body, a tool argument, a name a model gives) go through this, so
// "__proto__" and other inherited names read as "not there" instead of returning
// Object.prototype.
export const own = (table, key) => (table != null && Object.hasOwn(table, key) ? table[key] : undefined)

export function groupBlockSession(rooms, botId, blocked) {
  if (typeof blocked.roomId !== 'string' || blocked.roomId === '') return undefined
  const room = own(rooms, blocked.roomId)
  if (!Array.isArray(room?.members) || !room.members.includes(botId)) return undefined
  const current = own(room.sessions, botId)
  if (typeof current !== 'string' || current === '') return undefined
  return blocked.sessionId === undefined || blocked.sessionId === current ? current : undefined
}

export function pendingPartSwitchSession(switching, rooms, botId, blocked) {
  if (blocked?.code !== 'PART_SWITCH_FAILED') return undefined
  if (typeof blocked.roomId !== 'string' || blocked.roomId === '') return undefined
  const room = own(rooms, blocked.roomId)
  if (!Array.isArray(room?.members) || !room.members.includes(botId)) return undefined
  if (switching == null || typeof switching !== 'object' || Array.isArray(switching)) return undefined
  for (const [sid, entry] of Object.entries(switching)) {
    if (entry != null && entry.archiveOnly !== true && entry.orphanOnly !== true && entry.botId === botId && entry.roomId === blocked.roomId) {
      return sid
    }
  }
  return undefined
}

// Safe, collision-free filename for an externalized segment handover note under
// `<home>/segment-notes/`. Pure lowercase ASCII ids (not Windows reserved device names)
// stay readable; anything else (uppercase on case-insensitive macOS/Windows, separators,
// reserved device names, long ids) maps to `h.<sha256>.md` which can never collide with
// plain ids because `.` is disallowed in plain ids.
const SAFE_SEGMENT_ID = /^[a-z0-9_-]{1,120}$/
const WIN_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const SEGMENT_NOTE_CONCURRENCY = 16
const NOTE_MISSING_TTL_MS = 5_000
export function segmentNoteFile(sessionId) {
  const raw = String(sessionId ?? '')
  if (SAFE_SEGMENT_ID.test(raw) && !WIN_RESERVED.test(raw)) return `${raw}.md`
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 32)
  return `h.${digest}.md`
}

async function eachLimited(items, limit, work) {
  if (items.length === 0) return
  let next = 0
  const lane = async () => {
    while (next < items.length) {
      const item = items[next]
      next += 1
      await work(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
}

export function install(rt) {
  const { ctx, home, statePath } = rt

  /** @type {{version:1, lastSeenVersion?:string, workspaceId?:string, teamWorkDir?:string, mainBotIds:string[], bots:Record<string,any>, rooms:Record<string,any>, agents:Record<string,any>, sections:any[], capabilities:{items:Record<string,any>}, exchanges:any[], exchangeTurns:Record<string,number[]>, externalSessions:Record<string,any>, contextParts:Record<string,any>, revision:number}} */
  const state = { version: 1, mainBotIds: [], bots: {}, rooms: {}, agents: {}, sections: [], capabilities: { items: {} }, exchanges: [], exchangeTurns: {}, externalSessions: {}, works: {}, closedWorks: {}, pairLoops: {}, workSeq: 0, requests: {}, questions: {}, views: {}, resolvedViews: {}, closedCards: {}, closedCardSeqs: {}, configProposals: {}, prefs: {}, switching: {}, contextParts: {}, revision: 0 }
  let loaded = null
  let storeReady = false
  let hadPersistedTeam = false
  let writing = Promise.resolve()
  const { warn } = rt
  const sessionIdOf = id => (typeof id === 'string' && id !== '' ? id : undefined)

  // Externalized segment handover notes under `<home>/segment-notes/<safe>.md`, backed
  // by an O(1) lazy cache so `noteText` / `read_own_chat` / `handoffPackage` stay fast
  // and synchronous without rewriting multi-KB handover text inside `state.json`.
  const notesDir = join(home, 'segment-notes')
  /** @type {Map<string, string>} */
  const noteCache = new Map()
  // Negative cache mapping sessionId -> expiry timestamp (ms) so an externally restored
  // file recovers after NOTE_MISSING_TTL_MS, or Infinity for a privacy-safe delete
  // tombstone when unlink failed with a non-ENOENT error.
  /** @type {Map<string, number>} */
  const noteMissing = new Map()
  const isNoteMissing = (sid) => {
    const until = noteMissing.get(sid)
    if (until === undefined) return false
    if (until === Infinity || Date.now() < until) return true
    noteMissing.delete(sid)
    return false
  }
  const markNoteMissing = (sid, tombstone = false) => {
    noteMissing.set(sid, tombstone ? Infinity : Date.now() + NOTE_MISSING_TTL_MS)
  }
  /** @type {Map<string, Promise<string | undefined>>} */
  const noteReads = new Map()
  /** @type {Set<Promise<unknown>>} */
  const activePreloads = new Set()
  let noteWarming
  let noteWarmingEpoch = -1
  /** @type {Map<string, Promise<unknown>>} */
  const noteOps = new Map()
  /** @type {Map<string, number>} */
  const noteSeq = new Map()
  const cleanupNoteSeq = (sid) => {
    if (!noteOps.has(sid) && !noteReads.has(sid)) noteSeq.delete(sid)
  }
  const queueNoteOp = (sessionId, run) => {
    const prev = noteOps.get(sessionId) ?? Promise.resolve()
    const next = prev.then(run, run)
    const settled = next.catch(() => {})
    noteOps.set(sessionId, settled)
    settled.finally(() => {
      if (noteOps.get(sessionId) === settled) {
        noteOps.delete(sessionId)
        cleanupNoteSeq(sessionId)
      }
    })
    return next
  }
  const loadSegmentNoteFromDisk = (sid) => {
    if (isNoteMissing(sid)) return undefined
    try {
      const text = readFileSync(join(notesDir, segmentNoteFile(sid)), 'utf8')
      noteMissing.delete(sid)
      noteCache.set(sid, text)
      return text
    } catch (error) {
      if (error?.code === 'ENOENT') markNoteMissing(sid)
      else warn('ds-bot: segment note for %s could not be read: %s', sid, error)
      return undefined
    }
  }
  const readSegmentNote = (segmentOrId) => {
    if (segmentOrId === undefined || segmentOrId === null) return undefined
    if (typeof segmentOrId === 'object') {
      if (Number.isInteger(segmentOrId.throughSeq)) return undefined
      if (typeof segmentOrId.note === 'string') return segmentOrId.note
      const sid = sessionIdOf(segmentOrId.sessionId)
      if (sid === undefined) return undefined
      if (noteCache.has(sid)) return noteCache.get(sid)
      if (segmentOrId.hasNote !== true) return undefined
      return loadSegmentNoteFromDisk(sid)
    }
    const sid = sessionIdOf(segmentOrId)
    if (sid === undefined) return undefined
    if (noteCache.has(sid)) return noteCache.get(sid)
    return loadSegmentNoteFromDisk(sid)
  }
  const readSegmentNoteAsync = async (segmentOrId) => {
    if (segmentOrId === undefined || segmentOrId === null) return undefined
    let sid
    if (typeof segmentOrId === 'object') {
      if (Number.isInteger(segmentOrId.throughSeq)) return undefined
      if (typeof segmentOrId.note === 'string') return segmentOrId.note
      sid = sessionIdOf(segmentOrId.sessionId)
      if (sid === undefined) return undefined
      if (noteCache.has(sid)) return noteCache.get(sid)
      if (segmentOrId.hasNote !== true) return undefined
    } else {
      sid = sessionIdOf(segmentOrId)
      if (sid === undefined) return undefined
      if (noteCache.has(sid)) return noteCache.get(sid)
    }
    const pendingOp = noteOps.get(sid)
    if (pendingOp !== undefined) {
      await pendingOp
      if (noteCache.has(sid)) return noteCache.get(sid)
      if (isNoteMissing(sid)) return undefined
    }
    if (isNoteMissing(sid)) return undefined
    const existing = noteReads.get(sid)
    if (existing !== undefined) return existing
    const epoch = lockEpoch
    const seq = noteSeq.get(sid) ?? 0
    const job = (async () => {
      try {
        const text = await readFile(join(notesDir, segmentNoteFile(sid)), 'utf8')
        if ((noteSeq.get(sid) ?? 0) !== seq) {
          const op = noteOps.get(sid)
          if (op !== undefined) await op
          return noteCache.get(sid)
        }
        if (isNoteMissing(sid)) return undefined
        if (lockEpoch !== epoch) return noteCache.has(sid) ? noteCache.get(sid) : text
        if (!stopped && !noteOps.has(sid)) {
          noteMissing.delete(sid)
          noteCache.set(sid, text)
        }
        return text
      } catch (error) {
        if (error?.code === 'ENOENT') {
          if (!stopped && lockEpoch === epoch && (noteSeq.get(sid) ?? 0) === seq && !noteOps.has(sid)) {
            markNoteMissing(sid)
          }
          return undefined
        }
        if (!stopped) warn('ds-bot: segment note for %s could not be read: %s', sid, error)
        return undefined
      }
    })().finally(() => {
      if (noteReads.get(sid) === job) {
        noteReads.delete(sid)
        cleanupNoteSeq(sid)
      }
    })
    noteReads.set(sid, job)
    return job
  }
  const preloadSegmentNotes = (targets) => {
    if (stopped) return Promise.resolve(0)
    const isFull = targets === undefined
    if (isFull && noteWarming !== undefined && noteWarmingEpoch === lockEpoch) return noteWarming
    const raw = isFull ? allStateSegments() : (Array.isArray(targets) ? targets : [targets])
    const seenIds = new Set()
    const ids = []
    for (const item of raw) {
      if (item === undefined || item === null) continue
      let sid
      if (typeof item === 'object') {
        if (Number.isInteger(item.throughSeq) || typeof item.note === 'string' || item.hasNote !== true) continue
        sid = sessionIdOf(item.sessionId)
      } else {
        sid = sessionIdOf(item)
      }
      if (sid === undefined || seenIds.has(sid) || noteCache.has(sid) || isNoteMissing(sid)) continue
      seenIds.add(sid)
      ids.push(sid)
    }
    if (ids.length === 0) return Promise.resolve(0)
    const epoch = lockEpoch
    const job = (async () => {
      let count = 0
      await eachLimited(ids, SEGMENT_NOTE_CONCURRENCY, async (sid) => {
        if (stopped || lockEpoch !== epoch) return
        const text = await readSegmentNoteAsync(sid)
        if (text !== undefined) count += 1
      })
      return count
    })().finally(() => {
      activePreloads.delete(job)
      if (noteWarming === job) {
        noteWarming = undefined
        noteWarmingEpoch = -1
      }
    })
    activePreloads.add(job)
    if (isFull) {
      noteWarming = job
      noteWarmingEpoch = epoch
    }
    return job
  }
  const writeSegmentNote = (sessionId, text) => {
    const sid = sessionIdOf(sessionId)
    if (sid === undefined || typeof text !== 'string' || stopped || readOnly() !== undefined) return Promise.resolve(false)
    const epoch = lockEpoch
    const seq = (noteSeq.get(sid) ?? 0) + 1
    noteSeq.set(sid, seq)
    return queueNoteOp(sid, async () => {
      if (readOnly() !== undefined || lockEpoch !== epoch) return false
      const target = join(notesDir, segmentNoteFile(sid))
      const temp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
      try {
        await mkdir(notesDir, { recursive: true })
        if (readOnly() !== undefined || lockEpoch !== epoch) return false
        await writeFile(temp, text, 'utf8')
        if (readOnly() !== undefined || lockEpoch !== epoch) {
          await unlink(temp).catch(() => {})
          return false
        }
        await replaceFile(temp, target)
        // Confirmed write replacement: clear any prior tombstone/negative entry unless a
        // newer write or delete was queued after us; only populate cache in the same epoch.
        if (noteSeq.get(sid) === seq) {
          noteMissing.delete(sid)
          if (lockEpoch === epoch) noteCache.set(sid, text)
        }
        return true
      } catch (error) {
        await unlink(temp).catch(() => {})
        warn('ds-bot: segment note for %s not written: %s', sid, error)
        return false
      }
    })
  }
  const deleteSegmentNotes = (sessionIds) => {
    const raw = Array.isArray(sessionIds) ? sessionIds : [sessionIds]
    const ids = [...new Set(raw.map(sessionIdOf).filter(Boolean))]
    if (ids.length === 0) return Promise.resolve()
    for (const sid of ids) {
      noteCache.delete(sid)
    }
    if (stopped || readOnly() !== undefined) return Promise.resolve()
    const epoch = lockEpoch
    return Promise.all(ids.map((sid) => {
      // Set the privacy-safe Infinity tombstone immediately on enqueue so synchronous reads
      // cannot resurrect the old on-disk note while the async unlink is still in flight.
      markNoteMissing(sid, true)
      const seq = (noteSeq.get(sid) ?? 0) + 1
      noteSeq.set(sid, seq)
      return queueNoteOp(sid, async () => {
        if (readOnly() !== undefined || lockEpoch !== epoch) return
        let deleteFailed = false
        await unlink(join(notesDir, segmentNoteFile(sid))).catch((error) => {
          if (error?.code !== 'ENOENT') {
            deleteFailed = true
            warn('ds-bot: segment note for %s not deleted: %s', sid, error)
          }
        })
        // Only downgrade the Infinity tombstone to a normal short-TTL ENOENT entry after a
        // confirmed delete (unlink succeeded or ENOENT). On non-ENOENT failure, keep Infinity
        // so the leftover disk file can never resurface on later reads.
        if (noteSeq.get(sid) === seq) {
          noteCache.delete(sid)
          markNoteMissing(sid, deleteFailed)
        }
      })
    })).then(() => {})
  }
  const allStateSegments = () => {
    const list = []
    const pushList = (segments) => {
      if (!Array.isArray(segments)) return
      for (const segment of segments) {
        if (segment !== null && typeof segment === 'object') list.push(segment)
      }
    }
    for (const bot of Object.values(state.bots ?? {})) {
      if (bot === null || typeof bot !== 'object') continue
      pushList(bot.segments)
      for (const task of Array.isArray(bot.tasks) ? bot.tasks : []) {
        pushList(task?.inheritedSegments)
        pushList(task?.segments)
      }
    }
    for (const room of Object.values(state.rooms ?? {})) {
      if (room === null || typeof room !== 'object') continue
      pushList(room.parts)
      for (const segments of Object.values(room.segments ?? {})) pushList(segments)
    }
    return list
  }
  // Migrates inline `segment.note` bodies out of `state.json` into `<home>/segment-notes/`.
  // Fail-closed: if a disk write fails, the inline note stays intact on the segment.
  async function migrateSegmentNotes() {
    if (stopped || readOnly() !== undefined) return false
    const epoch = lockEpoch
    const writtenNotes = new Map()
    let changed = false
    for (const segment of allStateSegments()) {
      if (stopped || readOnly() !== undefined || lockEpoch !== epoch) break
      const sid = sessionIdOf(segment.sessionId)
      if (sid === undefined || typeof segment.note !== 'string') continue
      const note = segment.note
      let ok = writtenNotes.get(sid) === note
      if (!ok) {
        ok = await writeSegmentNote(sid, note)
        if (ok) writtenNotes.set(sid, note)
      }
      if (!ok) continue
      if (stopped || lockEpoch !== epoch) break
      if (segment.note === note) {
        delete segment.note
        segment.hasNote = true
        changed = true
      }
    }
    return changed
  }
  async function runStorageMigrations() {
    if (stopped || stuck !== undefined || readOnly() !== undefined) return false
    let changed = false
    if (typeof rt.migrateLegacyExchanges === 'function') {
      const movedExchanges = await rt.migrateLegacyExchanges().catch((error) => {
        warn('ds-bot: migrating legacy exchanges failed: %s', error)
        return false
      })
      if (movedExchanges) changed = true
    }
    if (stopped || stuck !== undefined || readOnly() !== undefined) return changed
    const movedNotes = await migrateSegmentNotes().catch((error) => {
      warn('ds-bot: migrating segment notes failed: %s', error)
      return false
    })
    if (movedNotes) changed = true
    return changed
  }

  const EMPTY = JSON.stringify(state)
  // The other dsh host that holds state.lock while this one only reads (see home-lock.js);
  // undefined while this host may write.
  let holder
  let lockBroken = false
  let stuck
  let warnedReadOnly = false
  let stopped = false
  // mtime and size of the state.json this host last read or wrote.
  let seen = ''
  // Bumped each time the in-memory state is replaced from the file, so a queued
  // save cannot write a snapshot taken of the state it replaced.
  let lockEpoch = 0
  // Bumped each time this host newly claims the state lock. A write lease captured
  // under one ownership never becomes valid again after the lock is lost and retaken.
  let lockLeaseSerial = 0
  let lockOwned = false
  const adoptListeners = new Set()
  const onAdopted = (listener) => {
    adoptListeners.add(listener)
    return () => adoptListeners.delete(listener)
  }
  // The stamp is the file IDENTITY, not just its content shape: dev:ino pin the
  // inode, so a same-length, same-mtime replacement written by an outside actor
  // (copy + rename + utimes to restore the original mtime) can never collide
  // with the file this host published. mtimeMs and size still discriminate
  // in-place edits on filesystems whose inode numbers are unstable or always
  // zero (some network/FUSE volumes), where dev:ino degrade to constants and
  // the stamp is no worse than the plain mtime:size shape it replaced.
  const formatStamp = (st) => `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`
  const stamp = () => {
    try {
      return formatStamp(statSync(statePath))
    } catch {
      return ''
    }
  }
  const stampAsync = async () => {
    try {
      return formatStamp(await stat(statePath))
    } catch {
      return ''
    }
  }
  const lock = homeLock(join(home, 'state.lock'), { onWarn: warn })
  const writeLeaseListeners = new Set()
  let lastEmittedLeaseKey = ''
  let leaseNotifyQueued = false
  const leaseKeyOf = (lease) => (lease ? `${lease.access}:${lease.epoch}:${lease.serial}` : 'none')
  const emitWriteLeaseIfChanged = () => {
    const access = stopped || readOnly() !== undefined ? undefined : (lockBroken ? 'unlocked' : (lock.owns() ? 'locked' : undefined))
    const lease = access === undefined
      ? undefined
      : Object.freeze({ epoch: lockEpoch, serial: access === 'locked' ? lockLeaseSerial : 0, access })
    const key = leaseKeyOf(lease)
    if (key === lastEmittedLeaseKey) return
    lastEmittedLeaseKey = key
    for (const listener of writeLeaseListeners) {
      try { listener(lease) } catch (error) { warn('ds-bot: write lease listener failed: %s', error) }
    }
  }
  const scheduleWriteLeaseNotify = () => {
    if (leaseNotifyQueued || writeLeaseListeners.size === 0) return
    leaseNotifyQueued = true
    queueMicrotask(() => {
      leaseNotifyQueued = false
      emitWriteLeaseIfChanged()
    })
  }
  const onWriteLeaseChanged = (listener) => {
    writeLeaseListeners.add(listener)
    return () => writeLeaseListeners.delete(listener)
  }
  const ownsLock = () => {
    const wasOwned = lockOwned
    const owned = lock.owns()
    if (!owned) {
      lockOwned = false
      if (wasOwned) scheduleWriteLeaseNotify()
    }
    return owned
  }
  const trackLockClaim = () => {
    if (holder !== undefined) {
      const wasOwned = lockOwned
      lockOwned = false
      if (wasOwned) scheduleWriteLeaseNotify()
      return
    }
    if (!ownsLock()) return
    if (!lockOwned) {
      lockLeaseSerial += 1
      lockOwned = true
      scheduleWriteLeaseNotify()
    } else {
      lockOwned = true
    }
  }
  const claimLock = () => {
    if (lockBroken) return
    try {
      mkdirSync(home, { recursive: true })
      holder = lock.claim()
      trackLockClaim()
      scheduleWriteLeaseNotify()
    } catch (error) {
      // An unusable lock (a read-only or odd file system) must not stop the team; a
      // save that then cannot write still rejects.
      lockBroken = true
      lockOwned = false
      holder = undefined
      warn('ds-bot: cannot lock %s, so another dsh on the same data could undo changes: %s', home, error)
      scheduleWriteLeaseNotify()
    }
  }
  const readOnly = () => {
    if (stuck !== undefined) return `The Bot team file ${statePath} could not be read (${stuck}). DK Bots does not change it; fix or move the file and reload.`
    if (holder === undefined) return undefined
    const where = holder.pid ? `pid ${holder.pid}${holder.host ? ` on ${holder.host}` : ''}` : 'unknown process'
    return `The Bot team in ${home} is open in another dsh (Web or Desktop, ${where}). This window shows the team but cannot change it; close the other one and reload.`
  }

  // Synchronous on purpose: the saved team and the session indexes built from it
  // exist before the first tool or shell env call can resolve a Session.
  const readFileState = () => {
    let contents
    try {
      contents = readFileSync(statePath, 'utf8')
    } catch (error) {
      seen = stamp()
      if (error?.code === 'ENOENT') {
        stuck = undefined
        return undefined
      }
      stuck = error?.code ?? error?.message ?? String(error)
      warn('ds-bot: unreadable state %s: %s', statePath, error)
      return undefined
    }
    seen = stamp()
    let parsed
    try {
      parsed = JSON.parse(contents)
    } catch (error) {
      const backup = `${statePath}.broken-${Date.now()}`
      try {
        copyFileSync(statePath, backup)
        stuck = undefined
        warn('ds-bot: unreadable state %s: %s; backed up as %s', statePath, error, backup)
      } catch (copyError) {
        stuck = copyError?.code ?? copyError?.message ?? error?.message ?? String(error)
        warn('ds-bot: unreadable state %s: %s; backup failed: %s', statePath, error, copyError)
      }
      return undefined
    }
    if (parsed?.version === 1) {
      stuck = undefined
      return parsed
    }
    stuck = 'saved by a newer DK Bots; update DK Bots'
    return undefined
  }
  // Side-effect-free async snapshot read: reads contents and stat from the SAME opened
  // file handle so `seen` always pairs with the exact bytes parsed, and callers can
  // discard stale reads without clobbering module-level `seen` or `stuck`.
  const readFileStateAsync = async () => {
    let fh
    let contents
    let nextSeen = ''
    try {
      fh = await openFile(statePath, 'r')
      contents = await fh.readFile('utf8')
      nextSeen = formatStamp(await fh.stat())
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { state: undefined, seen: '', stuck: undefined }
      }
      nextSeen = await stampAsync()
      return {
        state: undefined,
        seen: nextSeen,
        stuck: error?.code ?? error?.message ?? String(error),
        readError: error,
      }
    } finally {
      await fh?.close().catch(() => {})
    }
    let parsed
    try {
      parsed = JSON.parse(contents)
    } catch (error) {
      return { state: undefined, seen: nextSeen, stuck: undefined, brokenError: error }
    }
    if (parsed?.version === 1) {
      return { state: parsed, seen: nextSeen, stuck: undefined }
    }
    return { state: undefined, seen: nextSeen, stuck: 'saved by a newer DK Bots; update DK Bots' }
  }
  const prepareReadStateAsync = async (snapshot) => {
    if (snapshot.readError !== undefined) {
      warn('ds-bot: unreadable state %s: %s', statePath, snapshot.readError)
      return { state: undefined, seen: snapshot.seen, stuck: snapshot.stuck }
    }
    if (snapshot.brokenError !== undefined) {
      const backup = `${statePath}.broken-${Date.now()}`
      try {
        await copyFile(statePath, backup)
        warn('ds-bot: unreadable state %s: %s; backed up as %s', statePath, snapshot.brokenError, backup)
        return { state: undefined, seen: snapshot.seen, stuck: undefined }
      } catch (copyError) {
        const nextStuck = copyError?.code ?? copyError?.message ?? snapshot.brokenError?.message ?? String(snapshot.brokenError)
        warn('ds-bot: unreadable state %s: %s; backup failed: %s', statePath, snapshot.brokenError, copyError)
        return { state: undefined, seen: snapshot.seen, stuck: nextStuck }
      }
    }
    return { state: snapshot.state, seen: snapshot.seen, stuck: snapshot.stuck }
  }

  // Fill `state` from the saved file and bring an older team up to date. Returns the
  // groups whose Session titles still need the new name.
  const adopt = (parsed) => {
    lockEpoch += 1
    noteCache.clear()
    for (const [sid, until] of noteMissing) {
      if (until !== Infinity) noteMissing.delete(sid)
    }
    noteReads.clear()
    noteWarming = undefined
    noteWarmingEpoch = -1
    hadPersistedTeam = parsed !== null && parsed !== undefined && (
      Object.keys(parsed.bots ?? {}).length > 0
      || Object.keys(parsed.rooms ?? {}).length > 0
      || Object.keys(parsed.agents ?? {}).length > 0
      || (typeof parsed.workspaceId === 'string' && parsed.workspaceId !== '')
    )
    const hadCapabilities = parsed !== null && parsed !== undefined && Object.hasOwn(parsed, 'capabilities')
    for (const key of Object.keys(state)) delete state[key]
    Object.assign(state, JSON.parse(EMPTY), parsed ?? {})
    if (parsed?.dshAccessMigrated !== true) delete state.dshAccessMigrated
    if (parsed?.defaultDshToolsSeeded !== true) delete state.defaultDshToolsSeeded
    if (parsed?.globalToolGrantsSeeded !== true) delete state.globalToolGrantsSeeded
    let migrated = !hadCapabilities
    if (state.grantRecordsMigrated !== undefined) {
      delete state.grantRecordsMigrated
      migrated = true
    }
    if (rt.isolatedHost) {
      // Keep a legacy folder choice without retaining a native project binding.
      const path = state.teamWorkDir ?? workspaceMainDirectory(ctx.workspaceRegistry, state.workspaceId ? ctx.workspaceRegistry?.get?.(state.workspaceId) : undefined)
      if (typeof path === 'string' && isAbsolute(path)) state.teamWorkDir = path
      else delete state.teamWorkDir
      if (state.workspaceId !== undefined) {
        delete state.workspaceId
        migrated = true
      }
    }
    if (state.lastSeenVersion !== undefined) {
      const cleanVersion = cleanSemver(state.lastSeenVersion)
      if (cleanVersion === null) {
        delete state.lastSeenVersion
        migrated = true
      } else if (cleanVersion !== state.lastSeenVersion) {
        state.lastSeenVersion = cleanVersion
        migrated = true
      }
    }
    if (!Array.isArray(state.exchanges)) state.exchanges = []
    if (state.externalSessions === null || typeof state.externalSessions !== 'object' || Array.isArray(state.externalSessions)) {
      state.externalSessions = {}
      migrated = true
    }
    state.prefs ??= {}
    if (state.contextParts === null || typeof state.contextParts !== 'object' || Array.isArray(state.contextParts)) state.contextParts = {}
    // Teams saved before the DSH Agent existed carry no `agents`; corrupt values reset.
    if (state.agents === null || typeof state.agents !== 'object' || Array.isArray(state.agents)) state.agents = {}
    // Preserve legacy `state.plugins` only when already present as an object so
    // `migrateLegacyOffFor` can still migrate old `plugins.offFor` rules on read.
    if (state.plugins !== undefined) {
      if (state.plugins === null || typeof state.plugins !== 'object' || Array.isArray(state.plugins)) {
        delete state.plugins
        migrated = true
      } else {
        if (state.plugins.slots === null || typeof state.plugins.slots !== 'object' || Array.isArray(state.plugins.slots)) state.plugins.slots = {}
        if (state.plugins.enabled === null || typeof state.plugins.enabled !== 'object' || Array.isArray(state.plugins.enabled)) state.plugins.enabled = {}
        if (state.plugins.offFor === null || typeof state.plugins.offFor !== 'object' || Array.isArray(state.plugins.offFor)) state.plugins.offFor = {}
        if (state.plugins.custom === null || typeof state.plugins.custom !== 'object' || Array.isArray(state.plugins.custom)) state.plugins.custom = {}
        if (state.plugins.snapshots === null || typeof state.plugins.snapshots !== 'object' || Array.isArray(state.plugins.snapshots)) state.plugins.snapshots = {}
        if (!Array.isArray(state.plugins.sources)) state.plugins.sources = []
        if (state.plugins.knownPrefixes === null || typeof state.plugins.knownPrefixes !== 'object' || Array.isArray(state.plugins.knownPrefixes)) state.plugins.knownPrefixes = {}
        // Migrate legacy `state.browser.active` if present and no slot value is saved yet.
        if (!state.plugins.slots.browser && typeof state.browser?.active === 'string' && state.browser.active.trim()) {
          const legacyActive = state.browser.active.trim()
          state.plugins.slots.browser = ['readonly', 'refs', 'script', 'task'].includes(legacyActive)
            ? `builtin:${legacyActive}`
            : legacyActive
        }
      }
    }
    if (state.capabilities === null || typeof state.capabilities !== 'object' || Array.isArray(state.capabilities)) {
      state.capabilities = { items: {} }
      migrated = true
    } else if (state.capabilities.items === null || typeof state.capabilities.items !== 'object' || Array.isArray(state.capabilities.items)) {
      state.capabilities.items = {}
      migrated = true
    }
    for (const key of ['disabledNames', 'disabledTools', 'disabledSkills', 'disabledMcpServers']) {
      const prev = state.capabilities[key]
      if (prev === undefined) continue
      const next = Array.isArray(prev)
        ? [...new Set(prev.filter(name => typeof name === 'string' && name !== ''))]
        : []
      if (JSON.stringify(prev) !== JSON.stringify(next)) {
        state.capabilities[key] = next
        migrated = true
      }
    }
    if (state.capabilities.globalToolGrants !== undefined) {
      const rawGrants = state.capabilities.globalToolGrants
      if (rawGrants === null || typeof rawGrants !== 'object' || Array.isArray(rawGrants)) {
        delete state.capabilities.globalToolGrants
        migrated = true
      } else {
        const cleanGrants = {}
        let changed = false
        for (const [id, val] of Object.entries(rawGrants)) {
          if (parseGrantId(id)?.kind === 'tool' && grantIdentity(rt, id) !== undefined && isValidGlobalToolGrantValue(id, val)) cleanGrants[id] = val
          else changed = true
        }
        if (changed) {
          state.capabilities.globalToolGrants = cleanGrants
          migrated = true
        }
      }
    }
    // Collect pack definitions before stripping pack items so per-Bot attachments
    // expand cleanly while respecting any prior `bot.capabilityDeny` entries.
    const packMap = new Map([[LEGACY_CATALOG_PACK, [...CATALOG_SKILLS]]])
    const removedPackNames = new Set([LEGACY_CATALOG_PACK])
    for (const [name, item] of Object.entries(state.capabilities.items)) {
      if (item?.kind !== 'pack') continue
      packMap.set(name, Array.isArray(item.items) ? item.items.filter(entry => typeof entry === 'string' && entry !== '') : [])
      removedPackNames.add(name)
      delete state.capabilities.items[name]
      migrated = true
    }
    if (Array.isArray(state.capabilities.disabledNames)) {
      const filteredDisabled = state.capabilities.disabledNames.filter(name => !removedPackNames.has(name))
      if (filteredDisabled.length !== state.capabilities.disabledNames.length) {
        state.capabilities.disabledNames = filteredDisabled
        migrated = true
      }
    }
    const expandLegacyRoots = (roots, denySet) => {
      const out = []
      const seen = new Set()
      const visit = (name, depth, stack) => {
        if (depth > 4 || typeof name !== 'string' || name === '' || denySet.has(name) || stack.has(name)) return
        const members = packMap.get(name)
        if (members) {
          const nextStack = new Set(stack)
          nextStack.add(name)
          for (const child of members) visit(child, depth + 1, nextStack)
          return
        }
        if (seen.has(name)) return
        seen.add(name)
        out.push(name)
      }
      for (const root of roots) visit(root, 0, new Set())
      return out
    }
    const knownGlobalToolNames = new Set([
      ...DEFAULT_NEW_BOT_DSH_TOOLS,
      ...globalToolIds(rt).map(grantId => parseGrantId(grantId)?.name).filter(Boolean),
    ])
    const isExactDenyName = (pattern) => (
      pattern === '*'
      || (typeof pattern === 'string'
        && pattern !== ''
        && !pattern.includes('*')
        && !pattern.startsWith('mcp:')
        && !pattern.startsWith('plugin:')
        && !pattern.startsWith('connector:')
        && !pattern.startsWith('mcp__')
        && !pattern.endsWith('_'))
    )
    if (state.bots === null || typeof state.bots !== 'object' || Array.isArray(state.bots)) state.bots = {}
    if (state.rooms === null || typeof state.rooms !== 'object' || Array.isArray(state.rooms)) state.rooms = {}
    for (const [id, bot] of Object.entries(state.bots)) {
      if (!bot || typeof bot !== 'object' || Array.isArray(bot)) {
        delete state.bots[id]
        migrated = true
        continue
      }
      if (sessionIdOf(bot.id) === undefined) bot.id = id
      const blocked = bot.blocked
      if (blocked !== undefined && (blocked === null || typeof blocked !== 'object' || Array.isArray(blocked) || typeof blocked.code !== 'string')) {
        delete bot.blocked
        migrated = true
      }
      const prevCaps = Array.isArray(bot.capabilities) ? bot.capabilities : undefined
      const prevPacks = Array.isArray(bot.packs) ? bot.packs : undefined
      const denySet = new Set(
        Array.isArray(bot.capabilityDeny)
          ? bot.capabilityDeny.filter(name => typeof name === 'string' && name !== '')
          : [],
      )
      const nextCaps = expandLegacyRoots(
        [...(prevCaps ?? []), ...(prevPacks ?? [])],
        denySet,
      )
      if (prevCaps === undefined || JSON.stringify(prevCaps) !== JSON.stringify(nextCaps)) {
        bot.capabilities = nextCaps
        migrated = true
      }
      if (Object.hasOwn(bot, 'packs')) {
        delete bot.packs
        migrated = true
      }
      if (Object.hasOwn(bot, 'capabilityDeny')) {
        delete bot.capabilityDeny
        migrated = true
      }
      if (bot.approvedCapabilitySources !== undefined) {
        if (bot.approvedCapabilitySources === null || typeof bot.approvedCapabilitySources !== 'object' || Array.isArray(bot.approvedCapabilitySources)) {
          delete bot.approvedCapabilitySources
          migrated = true
        } else {
          const capSet = new Set(bot.capabilities)
          const cleanApproved = {}
          let dirty = false
          for (const [capName, hash] of Object.entries(bot.approvedCapabilitySources)) {
            if (capSet.has(capName) && typeof hash === 'string' && LEGACY_SHA256_RE.test(hash)) cleanApproved[capName] = hash
            else dirty = true
          }
          if (Object.keys(cleanApproved).length === 0) {
            delete bot.approvedCapabilitySources
            migrated = true
          } else if (dirty) {
            bot.approvedCapabilitySources = cleanApproved
            migrated = true
          }
        }
      }
      if (bot.color !== currentColor(bot.color)) {
        bot.color = currentColor(bot.color)
        migrated = true
      }
      // Migrate both explicit picks and old teams that followed the profile default.
      // An omitted preset already means Standard. Do not write a new revision
      // just for reading such a team; persist the explicit id on its next save.
      if ((bot.agentPreset !== undefined && bot.agentPreset !== BOT_AGENT_PRESET)
        || bot.agentPresetDefault !== undefined || bot.agentPresetDefaultPending !== undefined) migrated = true
      bot.agentPreset = BOT_AGENT_PRESET
      delete bot.agentPresetDefault
      delete bot.agentPresetDefaultPending
      // Keep `bot.computer` non-object guard for legacy `bot.computer.level` reads in describeBot().
      if (bot.computer !== undefined && (bot.computer === null || typeof bot.computer !== 'object' || Array.isArray(bot.computer))) delete bot.computer
      if (bot.dshAccessRevision !== undefined && !(Number.isInteger(bot.dshAccessRevision) && bot.dshAccessRevision >= 0)) {
        delete bot.dshAccessRevision
        migrated = true
      }
      if (bot.dshAccessMigration !== undefined) {
        delete bot.dshAccessMigration
        migrated = true
      }
      const migrateGrantId = (raw) => {
        const parsed = parseGrantId(raw)
        if (!parsed) return undefined
        if (parsed.kind === 'tool' && parsed.name.startsWith('mcp__')) {
          const server = parseMcpToolServer(parsed.name)
          if (server && parsed.name.length > `mcp__${server}__`.length) {
            return `dsh:mcp:${server}:${parsed.name}`
          }
          return undefined
        }
        return parsed.raw
      }
      if (bot.dshAccess !== undefined) {
        if (bot.dshAccess === null || typeof bot.dshAccess !== 'object' || Array.isArray(bot.dshAccess)) {
          delete bot.dshAccess
          migrated = true
        } else {
          const prev = bot.dshAccess
          const expandedDeny = []
          const seenDeny = new Set()
          const pushDeny = name => {
            if (!name || seenDeny.has(name)) return
            seenDeny.add(name)
            expandedDeny.push(name)
          }
          for (const rawPattern of Array.isArray(prev.deny) ? prev.deny : []) {
            if (typeof rawPattern !== 'string') continue
            const pattern = rawPattern.trim()
            if (!pattern) continue
            if (isExactDenyName(pattern)) {
              pushDeny(pattern)
              continue
            }
            for (const toolName of knownGlobalToolNames) {
              if (matchesToolPattern(toolName, pattern)) pushDeny(toolName)
            }
          }
          const rawSelected = Array.isArray(prev.selected) ? prev.selected : []
          const cleaned = []
          const seenSelected = new Set()
          for (const entry of rawSelected) {
            const migratedId = migrateGrantId(entry)
            const canonical = migratedId !== undefined ? grantIdentity(rt, migratedId) : undefined
            if (canonical === undefined || seenSelected.has(canonical)) continue
            seenSelected.add(canonical)
            cleaned.push(canonical)
          }
          const next = normalizeDshAccess({ ...prev, deny: expandedDeny, selected: cleaned })
          const same = Object.keys(prev).length === Object.keys(next).length
            && Object.entries(next).every(([key, value]) => Array.isArray(value)
              ? Array.isArray(prev[key]) && prev[key].length === value.length && value.every((v, i) => v === prev[key][i])
              : prev[key] === value)
          if (!same) {
            bot.dshAccess = next
            migrated = true
          }
        }
      }
      if (bot.pendingLegacyIds !== undefined) {
        delete bot.pendingLegacyIds
        migrated = true
      }
      if (bot.grantRecords !== undefined) {
        const selectedSet = new Set(
          (Array.isArray(bot.dshAccess?.selected) ? bot.dshAccess.selected : [])
            .map(item => parseGrantId(item)?.raw)
            .filter(Boolean),
        )
        const nextRecords = []
        const seenRecords = new Set()
        for (const record of Array.isArray(bot.grantRecords) ? bot.grantRecords : []) {
          if (!record || typeof record !== 'object' || typeof record.id !== 'string') continue
          const migratedId = migrateGrantId(record.id)
          const canonical = migratedId !== undefined ? grantIdentity(rt, migratedId) : undefined
          if (canonical === undefined || !selectedSet.has(canonical) || seenRecords.has(canonical)) continue
          seenRecords.add(canonical)
          nextRecords.push({
            id: canonical,
            kind: parseGrantId(canonical)?.kind,
            identity: canonical,
            grantVersion: typeof record.grantVersion === 'number' ? record.grantVersion : 1,
            approvedAt: typeof record.approvedAt === 'number' ? record.approvedAt : Date.now(),
          })
        }
        if (JSON.stringify(nextRecords) !== JSON.stringify(bot.grantRecords)) {
          bot.grantRecords = nextRecords
          migrated = true
        }
      }
      if (bot.grantRecordsMigration !== undefined) {
        delete bot.grantRecordsMigration
        migrated = true
      }
      // LEGACY: Bots saved with a lab ran on that lab's default model; the model they
      // last ran on becomes their own, so dropping the lab changes nothing for them.
      if ('lab' in bot) {
        if (!bot.model && bot.appliedModel) bot.model = bot.appliedModel
        delete bot.lab
        migrated = true
      }
    }
    for (const [id, room] of Object.entries(state.rooms)) {
      if (!room || typeof room !== 'object' || Array.isArray(room)) {
        delete state.rooms[id]
        migrated = true
        continue
      }
      if (sessionIdOf(room.id) === undefined) room.id = id
      if (!Array.isArray(room.members)) room.members = []
    }
    for (const bot of Object.values(state.bots)) {
      const blocked = bot.blocked
      if (blocked?.roomId === undefined) continue
      const current = groupBlockSession(state.rooms, bot.id, blocked)
      if (current === undefined) {
        if (pendingPartSwitchSession(state.switching, state.rooms, bot.id, blocked) !== undefined) {
          if (blocked.sessionId !== undefined) {
            const { sessionId: _retired, ...rest } = blocked
            bot.blocked = rest
            migrated = true
          }
          continue
        }
        delete bot.blocked
        migrated = true
      } else if (blocked.sessionId === undefined) {
        bot.blocked = { ...blocked, sessionId: current }
        migrated = true
      }
    }
    // Null maps and null entries are repaired above. Migrating before that
    // threw on archives that previously still loaded.
    for (const target of [...Object.values(state.bots), ...Object.values(state.rooms)]) {
      if (!Object.hasOwn(target, 'autoApprove')) continue
      if (target.autoApprove === true) target.permission = 'review'
      delete target.autoApprove
      migrated = true
    }
    // A Bot has one conversation at a time again: a team saved with parts opened while
    // the Bot was busy (#1548, withdrawn) keeps them as earlier parts of its chat, still
    // readable. Each live one is listed in `retiredParts` until its tasks have moved to
    // the Bot's chat and its Session is archived, which stops what still runs there; the
    // list is saved, so a host that cannot finish now finishes at a later start.
    if (!Array.isArray(state.retiredParts)) delete state.retiredParts
    const liveTeamSessions = new Set()
    for (const [id, entry] of Object.entries(state.bots)) {
      if (entry === null || typeof entry !== 'object') continue
      const currentSid = sessionIdOf(entry.sessionId) ?? sessionIdOf(entry.id) ?? id
      if (currentSid !== undefined) liveTeamSessions.add(currentSid)
      for (const task of Array.isArray(entry.tasks) ? entry.tasks : []) {
        const taskSid = sessionIdOf(task?.sessionId)
        if (taskSid !== undefined) liveTeamSessions.add(taskSid)
        for (const seg of Array.isArray(task?.segments) ? task.segments : []) {
          const segSid = sessionIdOf(seg?.sessionId)
          if (segSid !== undefined) liveTeamSessions.add(segSid)
        }
      }
    }
    for (const [id, room] of Object.entries(state.rooms)) {
      if (room === null || typeof room !== 'object') continue
      const roomSid = sessionIdOf(room.sessionId) ?? sessionIdOf(room.id) ?? id
      if (roomSid !== undefined) liveTeamSessions.add(roomSid)
      for (const sid of Object.values(room.sessions ?? {})) {
        const memberSid = sessionIdOf(sid)
        if (memberSid !== undefined) liveTeamSessions.add(memberSid)
      }
    }
    let foldedOpenParts = false
    for (const [id, bot] of Object.entries(state.bots)) {
      if (bot === null || typeof bot !== 'object' || !Object.hasOwn(bot, 'openParts')) continue
      const botId = sessionIdOf(bot.id) ?? id
      const existingSegments = Array.isArray(bot.segments) ? bot.segments : []
      const seen = new Set([...liveTeamSessions, ...existingSegments.map(segment => sessionIdOf(segment?.sessionId)).filter(Boolean)])
      const now = Date.now()
      const segments = Array.isArray(bot.segments) ? [...bot.segments] : []
      // Earlier parts are kept in time order: each one starts where the one before ended.
      const fold = (segment) => {
        const at = segments.findIndex(other => Number(other?.endedAt) > segment.endedAt)
        segments.splice(at === -1 ? segments.length : at, 0, segment)
      }
      for (const part of Array.isArray(bot.openParts) ? bot.openParts : []) {
        const sid = sessionIdOf(part?.sessionId)
        const earlier = Array.isArray(part?.segments) ? part.segments.filter(segment => sessionIdOf(segment?.sessionId) !== undefined) : []
        if (sid === undefined && earlier.length === 0) continue
        for (const segment of earlier) {
          const segId = sessionIdOf(segment.sessionId)
          if (seen.has(segId)) continue
          seen.add(segId)
          fold({ ...segment, endedAt: Number.isFinite(segment.endedAt) ? segment.endedAt : now })
        }
        // A live part has no end of its own: it is placed where its last Session began.
        const began = Math.max(Number.isFinite(part.startedAt) ? part.startedAt : 0, ...earlier.map(segment => Number.isFinite(segment.endedAt) ? segment.endedAt : 0))
        if (sid !== undefined && !seen.has(sid)) {
          seen.add(sid)
          fold({ sessionId: sid, endedAt: began > 0 ? began : now })
          if (!(state.retiredParts ?? []).some(item => sessionIdOf(item?.sessionId) === sid)) {
            (state.retiredParts ??= []).push({ sessionId: sid, botId })
          }
        }
      }
      if (segments.length > 0 || Array.isArray(bot.segments)) bot.segments = segments
      delete bot.openParts
      migrated = true
      foldedOpenParts = true
    }
    if (migrateLocalRoutes(state)) migrated = true
    if (migrateRemovedLocalAgents(state)) migrated = true
    if (migrateRemovedAppearanceAndProviders(state)) migrated = true
    if (migrateLegacyDeadFields(state)) migrated = true
    // The team has a single locked Chief: fold legacy `mainBotId`, drop missing/duplicate
    // ids, and demote any extra Main Bots to ordinary Bots while preserving their history,
    // folders, granted capabilities, and group-admin roles.
    if (!Array.isArray(state.mainBotIds)) {
      state.mainBotIds = []
      migrated = true
    }
    if ('mainBotId' in state) {
      if (state.mainBotId && !state.mainBotIds.includes(state.mainBotId)) state.mainBotIds.unshift(state.mainBotId)
      delete state.mainBotId
      migrated = true
    }
    const prevMainIds = state.mainBotIds
    const validMainIds = prevMainIds.filter((id, index) => typeof id === 'string' && state.bots[id] && prevMainIds.indexOf(id) === index)
    if (validMainIds.length !== prevMainIds.length) migrated = true
    if (validMainIds.length > 1) {
      const [primaryMainId, ...demotedIds] = validMainIds
      for (const demotedId of demotedIds) {
        if (state.bots[demotedId]?.kickoff?.main === true) delete state.bots[demotedId].kickoff
      }
      state.mainBotIds = [primaryMainId]
      migrated = true
    } else {
      state.mainBotIds = validMainIds
    }
    // Migrate legacy singleton Chief with no saved permission preset to 'review'.
    const chiefId = state.mainBotIds[0]
    if (chiefId && state.bots[chiefId] && (state.bots[chiefId].permission === undefined || state.bots[chiefId].permission === null || state.bots[chiefId].permission === '')) {
      state.bots[chiefId].permission = 'review'
      migrated = true
    }
    // LEGACY: Bot-to-Bot privacy isolation was removed; silently strip legacy flags and archives on read.
    if (Object.hasOwn(state, 'privateArchives')) {
      delete state.privateArchives
      migrated = true
    }
    for (const bot of Object.values(state.bots)) {
      if (bot === null || typeof bot !== 'object') continue
      if (Object.hasOwn(bot, 'private')) { delete bot.private; migrated = true }
      if (Object.hasOwn(bot, 'privacy')) { delete bot.privacy; migrated = true }
      if (bot.botType === 'private') { delete bot.botType; migrated = true }
    }
    for (const room of Object.values(state.rooms)) {
      if (room === null || typeof room !== 'object') continue
      if (Object.hasOwn(room, 'private')) { delete room.private; migrated = true }
      if (Object.hasOwn(room, 'privacy')) { delete room.privacy; migrated = true }
    }
    if (!Array.isArray(state.sections)) state.sections = []
    else {
      const seen = new Set()
      state.sections = state.sections
        .filter(sec => sec && typeof sec === 'object' && typeof sec.id === 'string' && sec.id !== '' && typeof sec.name === 'string' && sec.name.trim() !== '' && !seen.has(sec.id) && seen.add(sec.id))
        .map(sec => ({
          id: sec.id,
          name: sec.name.trim().slice(0, SECTION_NAME_MAX),
          ...(sec.collapsed === true ? { collapsed: true } : {}),
          ...(SECTION_COLORS.includes(sec.color) ? { color: sec.color } : {}),
        }))
    }
    const sectionIds = new Set(state.sections.map(sec => sec.id))
    for (const entry of [...Object.values(state.bots), ...Object.values(state.rooms), ...Object.values(state.agents)]) {
      if (entry.sectionId !== undefined && (typeof entry.sectionId !== 'string' || !sectionIds.has(entry.sectionId) || entry.id === state.mainBotIds[0])) {
        delete entry.sectionId
        // Drop section-local pinOrder along with an orphan sectionId so it does not leak into ungrouped.
        if (entry.pinOrder !== undefined) delete entry.pinOrder
        migrated = true
      }
      if (entry.pinOrder !== undefined && (entry.pinned !== true || typeof entry.pinOrder !== 'number' || !Number.isFinite(entry.pinOrder) || entry.id === state.mainBotIds[0])) {
        delete entry.pinOrder
        migrated = true
      }
    }
    // Keep the upstream migration flag. Never replace an existing shape or photo.
    if (state.whaleStored !== true) {
      const first = Object.values(state.bots).reduce((best, bot) => (best === undefined || (bot.createdAt ?? 0) < (best.createdAt ?? 0) ? bot : best), undefined)
      if (first !== undefined && state.mainBotIds.includes(first.id)) {
        if (!first.avatar?.shape && !first.avatar?.image && !first.avatarId) first.avatar = { ...first.avatar, shape: 'dk-pebble' }
        if (!first.color) first.color = 'deepseek'
      }
      state.whaleStored = true
      if (first !== undefined) migrated = true
    }
    if (Object.hasOwn(LEGACY_THEMES, state.prefs.theme ?? '')) {
      state.prefs.theme = LEGACY_THEMES[state.prefs.theme]
      migrated = true
    }
    if (state.prefs.defaultBotPreset !== undefined) {
      delete state.prefs.defaultBotPreset
      migrated = true
    }
    if (state.works === null || typeof state.works !== 'object' || Array.isArray(state.works)) state.works = {}
    if (state.closedWorks === null || typeof state.closedWorks !== 'object' || Array.isArray(state.closedWorks)) state.closedWorks = {}
    if (state.pairLoops === null || typeof state.pairLoops !== 'object' || Array.isArray(state.pairLoops)) state.pairLoops = {}
    if (!Number.isInteger(state.workSeq) || state.workSeq < 0) state.workSeq = 0
    if (state.requests === null || typeof state.requests !== 'object' || Array.isArray(state.requests)) state.requests = {}
    // Group call batches (groups.js); a batch that is not whole is dropped.
    if (state.roomBatches === null || typeof state.roomBatches !== 'object' || Array.isArray(state.roomBatches)) state.roomBatches = {}
    for (const [key, batch] of Object.entries(state.roomBatches)) {
      if (!Array.isArray(batch?.pending) || !Array.isArray(batch.done) || !Array.isArray(batch.results) || batch.key !== key) delete state.roomBatches[key]
    }
    // Pending group report-back watchers (groups.js); malformed entries are dropped.
    if (state.roomReports === null || typeof state.roomReports !== 'object' || Array.isArray(state.roomReports)) state.roomReports = {}
    for (const [key, report] of Object.entries(state.roomReports)) {
      if (!report || typeof report !== 'object' || report.id !== key || typeof report.roomId !== 'string' || typeof report.botId !== 'string') delete state.roomReports[key]
    }
    // IM return origins for dispatched Bot/group replies (handoffs.js / im/index.js).
    if (state.imReplyOrigins === null || typeof state.imReplyOrigins !== 'object' || Array.isArray(state.imReplyOrigins)) state.imReplyOrigins = {}
    for (const [key, origin] of Object.entries(state.imReplyOrigins)) {
      const validOrigin = origin && typeof origin === 'object'
        && (origin.mixed === true || (typeof origin.connId === 'string' && typeof origin.chatKey === 'string'))
      if (!validOrigin) delete state.imReplyOrigins[key]
    }
    if (state.views === null || typeof state.views !== 'object' || Array.isArray(state.views)) state.views = {}
    if (state.resolvedViews === null || typeof state.resolvedViews !== 'object' || Array.isArray(state.resolvedViews)) state.resolvedViews = {}
    if (state.closedCards === null || typeof state.closedCards !== 'object' || Array.isArray(state.closedCards)) state.closedCards = {}
    if (state.closedCardSeqs === null || typeof state.closedCardSeqs !== 'object' || Array.isArray(state.closedCardSeqs)) state.closedCardSeqs = {}
    if (state.configProposals === null || typeof state.configProposals !== 'object' || Array.isArray(state.configProposals)) state.configProposals = {}
    // LEGACY: v0.3.2 kept closed dock views here, pinning them above the composer.
    if ('closedViews' in state) {
      delete state.closedViews
      migrated = true
    }
    // LEGACY: aside cards lived in this file only before the feature shipped;
    // they are kept under btw/ per part now. A saved copy is dropped, not moved.
    if ('btwCards' in state) {
      delete state.btwCards
      migrated = true
    }
    const writer = holder === undefined && stuck === undefined
    // LEGACY: Bots no longer count the rounds they start in a group.
    for (const room of Object.values(state.rooms)) {
      if (!('botRounds' in room)) continue
      delete room.botRounds
      migrated = true
    }
    // LEGACY: the late-round limit went with the round caps, and the relay limit that
    // followed it went too. Calls it parked stay until the group's next round runs them.
    for (const room of Object.values(state.rooms)) {
      if (['lateRounds', 'quietNoticed', 'quietShown', 'relays', 'relayLimit'].every(key => room[key] === undefined)) continue
      delete room.lateRounds
      delete room.quietNoticed
      delete room.quietShown
      delete room.relays
      delete room.relayLimit
      migrated = true
    }
    // Groups from before group settings existed reply in turn, led by a Main Bot member.
    for (const room of Object.values(state.rooms)) {
      if (room.admin !== undefined && ROOM_MODES.includes(room.mode)) continue
      if (room.admin === undefined) room.admin = room.members.find(id => state.mainBotIds.includes(id)) ?? null
      if (!ROOM_MODES.includes(room.mode)) room.mode = 'everyone'
      room.notice ??= ''
      migrated = true
    }
    // A Bot deleted while a group was made or changed could stay listed in it, even as its
    // admin; it leaves the group now.
    for (const room of Object.values(state.rooms)) {
      const members = room.members.filter(id => state.bots[id])
      const admin = members.includes(room.admin) ? room.admin : null
      if (members.length === room.members.length && admin === room.admin) continue
      room.members = members
      room.admin = admin
      migrated = true
    }
    // Teams from before #206 kept every long message whole in this file, written whole on
    // every save. When the pair ledger migration is installed, keep the full text intact
    // so `migrateLegacyExchanges()` preserves it whole in `bot/ledger/pair-*.jsonl`; only
    // standalone store runs without delivery truncate inline.
    if (typeof rt.migrateLegacyExchanges !== 'function') {
      for (const entry of state.exchanges) {
        if (typeof entry.text !== 'string' || entry.text.length <= TEXT_KEPT || entry.length !== undefined) continue
        entry.length = entry.text.length
        entry.text = headOf(entry.text, TEXT_KEPT)
        migrated = true
      }
    }
    for (const room of writer ? Object.values(state.rooms) : []) {
      if (!Array.isArray(room.log)) continue
      const log = room.log.map(line => (typeof line.text === 'string' && line.length === undefined && typeof line.seq === 'number' ? rt.keepGroupLine(room.id, line, line.text) : line))
      if (log.some((line, index) => line !== room.log[index])) {
        room.log = log
        migrated = true
      }
    }
  const migrateLegacyOffFor = (writer) => {
    if (!writer || state.dshAccessMigrated === true) return false
    const slotPlugins = new Set(['dsh:dsh-ego-browser', 'dsh:ego-browser', 'dsh:browser'])
    for (const value of Object.values(state.plugins?.slots ?? {})) {
      if (typeof value === 'string' && value !== '') slotPlugins.add(value)
    }

    /** @type {Map<string, Set<string>>} */
    const extraDenyByBot = new Map()
    const addPattern = (botId, pattern) => {
      if (typeof botId !== 'string' || !own(state.bots, botId) || typeof pattern !== 'string' || pattern === '') return
      let set = extraDenyByBot.get(botId)
      if (!set) {
        set = new Set()
        extraDenyByBot.set(botId, set)
      }
      set.add(pattern)
    }

    // 1. Legacy connectors.<id>.offFor -> connector:<id>
    for (const [connId, entry] of Object.entries(state.connectors ?? {})) {
      if (!Array.isArray(entry?.offFor)) continue
      for (const botId of entry.offFor) addPattern(botId, `connector:${connId}`)
    }
    if (Array.isArray(state.mail?.offFor)) {
      for (const botId of state.mail.offFor) addPattern(botId, 'connector:mail')
    }

    // 2. Legacy non-slot plugins.offFor.<pluginId> -> known prefixes/names or plugin:<id>
    const formatPrefix = (prefix) => {
      if (typeof prefix !== 'string' || prefix === '') return undefined
      if (prefix.endsWith('*')) return prefix
      return prefix.endsWith('_') ? `${prefix}*` : prefix
    }
    for (const [pluginId, offBots] of Object.entries(state.plugins?.offFor ?? {})) {
      if (!Array.isArray(offBots) || offBots.length === 0) continue
      const customEntry = own(state.plugins?.custom, pluginId)
      if (
        slotPlugins.has(pluginId)
        || pluginId.startsWith('builtin:')
        || customEntry?.slot
      ) {
        continue
      }
      const patterns = new Set()
      const known = own(state.plugins?.knownPrefixes, pluginId)
      for (const prefix of Array.isArray(known) ? known : []) {
        const formatted = formatPrefix(prefix)
        if (formatted) patterns.add(formatted)
      }
      const snapshotEntry = own(state.plugins?.snapshots, pluginId)
      for (const entry of [customEntry, snapshotEntry]) {
        for (const prefix of Array.isArray(entry?.toolPrefixes) ? entry.toolPrefixes : []) {
          const formatted = formatPrefix(prefix)
          if (formatted) patterns.add(formatted)
        }
        for (const toolName of Array.isArray(entry?.toolNames) ? entry.toolNames : []) {
          if (typeof toolName === 'string' && toolName !== '') patterns.add(toolName)
        }
      }
      if (pluginId.startsWith('mcp:')) patterns.add(pluginId)
      if (patterns.size === 0) patterns.add(`plugin:${pluginId}`)
      for (const botId of offBots) {
        for (const pattern of patterns) addPattern(botId, pattern)
      }
    }

    if (extraDenyByBot.size === 0) return false
    let changed = false
    for (const [botId, additions] of extraDenyByBot) {
      const bot = state.bots[botId]
      const current = bot.dshAccess !== undefined ? normalizeDshAccess(bot.dshAccess) : normalizeDshAccess(undefined)
      const denySet = new Set(current.deny)
      let botChanged = bot.dshAccess === undefined
      for (const pattern of additions) {
        if (!denySet.has(pattern)) {
          denySet.add(pattern)
          botChanged = true
        }
      }
      if (botChanged) {
        bot.dshAccess = normalizeDshAccess({ ...current, deny: [...denySet] })
        changed = true
      }
    }
    state.dshAccessMigrated = true
    return changed || true
  }

    // Migrate legacy SHA-256 identities on pending access approval cards so they can
    // be approved without reject + reopen.
    if (state.configProposals && typeof state.configProposals === 'object' && !Array.isArray(state.configProposals)) {
      for (const list of Object.values(state.configProposals)) {
        if (!Array.isArray(list)) continue
        for (const proposal of list) {
          if (proposal?.kind !== 'access' || !Array.isArray(proposal.accessItems)) continue
          for (const item of proposal.accessItems) {
            if (!item || item.state !== 'pending' || typeof item.identity !== 'string' || !LEGACY_SHA256_RE.test(item.identity)) continue
            const nextId = grantIdentity(rt, item.capability)
            if (nextId !== undefined) {
              item.identity = nextId
            } else {
              delete item.identity
              item.sourceUnavailable = true
            }
            migrated = true
          }
        }
      }
    }

    // Unnamed groups from before names followed their members may still list old names.
    const stale = Object.values(state.rooms).filter(room => !room.named && room.name !== rt.autoRoomName(room.members))
    for (const room of stale) room.name = rt.autoRoomName(room.members)
    // Run once so a later explicit revocation cannot be undone on restart.
    if (writer && state.mcpSourcesMigrated !== true) {
      migrateMcpSourceApprovals(state)
      state.mcpSourcesMigrated = true
      migrated = true
    }
    const migratedDshAccess = migrateLegacyOffFor(writer)
    if (migratedDshAccess) migrated = true
    // Capture the old roster before a Bot can be created, even if the preset
    // has no tools yet. Only these Bots may carry copied v0.0.81–87 defaults.
    if (writer && state.defaultDshToolsSeeded === true && state.globalToolGrantsSeeded !== true
      && state.capabilities.legacyDefaultBotIds === undefined) {
      state.capabilities.legacyDefaultBotIds = Object.keys(state.bots)
      migrated = true
    }
    if (writer && storeReady) scheduleLateDefaultSeed()
    if (writer && pruneExternalSessions()) migrated = true
    indexSessions()
    for (const listener of adoptListeners) {
      try { listener() } catch (error) { warn('ds-bot: adopted listener failed: %s', error) }
    }
    emitWriteLeaseIfChanged()
    return { migrated: migrated || stale.length > 0, stale, foldedOpenParts, migratedDshAccess }
  }

  // Consume each default once. Never infer a pending default from a missing
  // grant: users can revoke even when the provider is offline.
  function planDefaultGlobalTools(defs) {
    const pending = pendingDefaultToolIds(state)
    const live = new Set(defaultTeamGlobalToolIds(rt, defs))
    const defaults = pending.filter(id => live.has(id))
    if (!defaults.length) return
    const nextGrants = { ...state.capabilities.globalToolGrants }
    for (const id of defaults) {
      if (!Object.hasOwn(nextGrants, id)) nextGrants[id] = id
    }
    return planDefaultToolDecisions(rt, { consumedIds: defaults, nextGlobalGrants: nextGrants })
  }

  let lateSeedTimer = null
  let lateSeedRetryMs = 50
  let lateSeedRetryAfterSave = false
  let lateSeedInFlight = false
  let toolsChangedDuringLoad = false
  const seedLateDefaults = async () => {
    const epoch = lockEpoch
    const defs = await readBotToolDefs(rt)
    const seed = async commit => {
      if (stopped || epoch !== lockEpoch || readOnly() !== undefined) return
      return withAllBotLocks(rt, async () => {
        if (stopped || epoch !== lockEpoch || readOnly() !== undefined) return
        const update = planDefaultGlobalTools(defs)
        if (!update) return
        lateSeedInFlight = true
        try {
          await commit(update)
          lateSeedRetryMs = 50
          lateSeedRetryAfterSave = false
        } finally {
          lateSeedInFlight = false
        }
        bumpBotSessionEpochs(rt, Object.keys(state.bots), 'global-tool-grants-changed')
        rt.reapplyToolMasks?.()
      })
    }
    // Serialize with manual decisions; the standalone store has no RPC queue.
    if (rt.commitTeamAvailability) return rt.commitTeamAvailability(seed)
    return seed(({ apply, rollback }) => save({ required: true, stage: () => { apply(); return rollback }, commit: apply }))
  }
  const scheduleLateDefaultSeed = (delayMs = 50) => {
    if (stopped || !storeReady || lateSeedTimer !== null || !pendingDefaultToolIds(state).length) return
    if (holder !== undefined || stuck !== undefined || readOnly() !== undefined) return
    lateSeedTimer = setTimeout(() => {
      lateSeedTimer = null
      void seedLateDefaults().catch(error => {
        warn('ds-bot: seeding global DSH tools failed: %s', error)
        if (!stopped && pendingDefaultToolIds(state).length && readOnly() === undefined) {
          lateSeedRetryAfterSave = true
          const wait = lateSeedRetryMs
          lateSeedRetryMs = Math.min(lateSeedRetryMs * 4, 2000)
          scheduleLateDefaultSeed(wait)
        }
      })
    }, delayMs)
    lateSeedTimer.unref?.()
  }
  const disposeLateSeedListener = ctx.on?.('tools/change', () => {
    // Preset activation can emit while load() is awaiting its first scope.
    if (!storeReady) toolsChangedDuringLoad = true
    else scheduleLateDefaultSeed()
  })

  const hasLoaded = () => storeReady
  const hasExistingTeamData = () => hadPersistedTeam
  const notifyStoreSync = () => {
    emitWriteLeaseIfChanged()
    rt.refreshCoordDb?.()
    rt.onStoreSync?.()
  }
  const syncReadOnly = () => {
    if (storeReady && adopting === undefined && (stuck !== undefined || holder !== undefined) && stamp() !== seen) {
      adopt(readFileState())
      notifyStoreSync()
    }
  }

  // Finishes what the fold of withdrawn parallel parts left (see adopt): only the host
  // that saves the team does it, and an entry stays listed until both steps succeed.
  let retiring
  let sweeping
  let waitingForSchedules
  // A part waiting to be retired may still run a turn, so it is not complete yet.
  const isRetiring = sessionId => Array.isArray(state.retiredParts) && state.retiredParts.some(entry => entry?.sessionId === sessionId)
  // How long retirement waits for DSH's schedule service, so no part is archived with
  // its reminders still on it.
  const scheduleDeadline = Date.now() + 10_000
  const retireParts = () => {
    if (retiring !== undefined || stopped || readOnly() !== undefined || !Array.isArray(state.retiredParts) || state.retiredParts.length === 0) return retiring
    const epoch = lockEpoch
    const run = (async () => {
      // The schedule service attaches after the store loads.
      await new Promise(resolve => setImmediate(resolve))
      if (stopped || readOnly() !== undefined || lockEpoch !== epoch || !Array.isArray(state.retiredParts) || state.retiredParts.length === 0) return
      if (rt.schedulesPending?.() === true && Date.now() < scheduleDeadline) {
        waitingForSchedules ??= setTimeout(() => { waitingForSchedules = undefined; void retireParts() }, scheduleDeadline - Date.now())
        waitingForSchedules.unref?.()
        return
      }
      const snapshot = state.retiredParts.slice()
      let changed = false
      const dropEntry = (entry, sessionId) => {
        if (!Array.isArray(state.retiredParts)) return
        const before = state.retiredParts.length
        state.retiredParts = state.retiredParts.filter(item => (sessionId !== undefined ? sessionIdOf(item?.sessionId) !== sessionId : item !== entry))
        if (state.retiredParts.length !== before) changed = true
      }
      for (const entry of snapshot) {
        if (stopped || readOnly() !== undefined || lockEpoch !== epoch || !Array.isArray(state.retiredParts)) return
        const sessionId = sessionIdOf(entry?.sessionId)
        try {
          if (sessionId !== undefined) {
            // Never archive or move schedules off any live team session (foreground chat,
            // active #783 background task, group member session, or group's own session).
            if (chatOwners.has(sessionId) || groupOwners.has(sessionId) || roomOwners.has(sessionId)) {
              dropEntry(entry, sessionId)
              continue
            }
            const target = botOf(entry.botId) === undefined ? undefined : chatOf(entry.botId)
            const registry = ctx.workspaceRegistry
            if (typeof rt.moveSchedules !== 'function' || typeof registry?.archiveSession !== 'function') continue
            const finishMove = target === undefined || target === sessionId ? undefined
              : await rt.moveSchedules(sessionId, target, { stopActivity: true })
            if (stopped || readOnly() !== undefined || lockEpoch !== epoch) return
            try {
              await registry.archiveSession(sessionId, { stopActivity: true })
            } catch (archiveError) {
              // Session already gone from DSH live registry and persistence: treat as retired.
              if (archiveError?.name !== 'WorkspaceUnknownSessionError') throw archiveError
            }
            await finishMove?.()
          }
          dropEntry(entry, sessionId)
        } catch (error) {
          warn('ds-bot: withdrawn parallel part %s not retired yet: %s', sessionId, error)
        }
      }
      if (stopped || readOnly() !== undefined || lockEpoch !== epoch) return
      if (Array.isArray(state.retiredParts) && state.retiredParts.length === 0) {
        delete state.retiredParts
        changed = true
      }
      if (changed) {
        await save().catch(error => warn('ds-bot: saving the retired parallel parts failed: %s', error))
      }
    })()
    const tracked = run.catch(error => warn('ds-bot: retiring withdrawn parallel parts failed: %s', error))
      .finally(() => { if (retiring === tracked) retiring = undefined })
    retiring = tracked
    return tracked
  }

  const backupPreRestructureState = () => {
    const backupPath = `${statePath}.pre-restructure.bak`
    if (!existsSync(statePath) || existsSync(backupPath)) return
    try {
      copyFileSync(statePath, backupPath)
    } catch (error) {
      warn('ds-bot: backing up state to %s failed: %s', backupPath, error)
    }
  }

  const load = () => loaded ??= (async () => {
    claimLock()
    if (holder !== undefined) warn('ds-bot: %s', readOnly())
    const { migrated, stale, migratedDshAccess } = adopt(readFileState())
    toolsChangedDuringLoad = false
    let seeded
    if (readOnly() === undefined && pendingDefaultToolIds(state).length) {
      const defs = await readBotToolDefs(rt)
      if (stopped) return
      if (readOnly() === undefined) seeded = planDefaultGlobalTools(defs)
    }
    seeded?.apply()
    storeReady = true
    if (toolsChangedDuringLoad) scheduleLateDefaultSeed()
    notifyStoreSync()
    if (holder !== undefined) {
      queueMicrotask(() => { if (!stopped) void preloadSegmentNotes() })
      return
    }
    if (teamWriteAccess() === 'locked') {
      const sweep = (async () => {
        const entries = await readdir(home)
        if (teamWriteAccess() !== 'locked') return
        for (const name of entries) {
          if (teamWriteAccess() !== 'locked') return
          const match = /^state\.json\.(\d+)(?:\.[a-f0-9]+)?\.tmp$/.exec(name)
          if (match === null || Number(match[1]) === process.pid) continue
          await unlink(join(home, name)).catch(() => {})
        }
      })().catch(() => {}).finally(() => { if (sweeping === sweep) sweeping = undefined })
      sweeping = sweep
    }
    const storageMigrated = stuck === undefined ? await runStorageMigrations() : false
    void retireParts()
    if ((migrated || seeded || storageMigrated) && stuck === undefined) {
      if (migratedDshAccess) backupPreRestructureState()
      // A failed write must not poison `loaded`: the migrated state stays in
      // memory and the next save() writes it.
      try {
        await save()
      } catch (error) {
        warn('ds-bot: saving the migrated Bot team failed: %s', error)
      }
    }
    // Warm externalized segment notes concurrently in the background without blocking startup.
    if (!stopped) queueMicrotask(() => { if (!stopped) void preloadSegmentNotes() })
    // Not awaited: renaming a session must not hold up the first roster read.
    for (const room of stale) void rt.retitleRoom(room)
  })()

  // An outside edit of state.json while this host held the lock, found at a
  // reclaim or by a queued write that saw the file change: this host's in-memory
  // state goes aside first, then the file on disk is adopted. Queued behind
  // `writing` — and behind any adopt already queued — so no save or second
  // refresh slips between finding the change and the adopt.
  let adopting
  const adoptAfterReclaim = () => {
    const run = (adopting ?? writing).then(async () => {
      if (await stampAsync() !== seen) {
        const aside = `${statePath}.replaced-${Date.now()}`
        try {
          await writeFile(aside, JSON.stringify(state))
          warn('ds-bot: %s changed while no host held the team; it is adopted and this host\'s state is kept as %s', statePath, aside)
        } catch (error) {
          warn('ds-bot: %s changed while no host held the team; it is adopted, and this host\'s state is lost because it could not be kept aside: %s', statePath, error)
        }
      }
      const next = await prepareReadStateAsync(await readFileStateAsync())
      seen = next.seen
      stuck = next.stuck
      const { foldedOpenParts } = adopt(next.state)
      notifyStoreSync()
      const storageMigrated = !stopped && stuck === undefined && readOnly() === undefined ? await runStorageMigrations() : false
      return foldedOpenParts || storageMigrated
    })
    writing = run.catch(() => {})
    // A save queued before this adopt must not take in later saves: they write the adopted state.
    queued = undefined
    const tracked = run.then((needsSave) => {
      if (adopting === tracked) adopting = undefined
      void retireParts()
      if (needsSave && !(state.retiredParts?.length > 0) && stuck === undefined && !stopped && readOnly() === undefined) {
        void save().catch(error => warn('ds-bot: saving the migrated Bot team failed: %s', error))
      }
    }, (error) => {
      if (adopting === tracked) adopting = undefined
      throw error
    })
    adopting = tracked
    return tracked
  }

  // The lock was this host's and is its own again. An adopt still queued is
  // awaited; otherwise the file is compared with what this host last saw:
  // unchanged means nothing external happened and the in-memory state stays,
  // changed means an outside edit is adopted the usual way.
  const reclaimHeld = () => {
    warnedReadOnly = false
    if (adopting !== undefined) return adopting
    return stamp() === seen ? undefined : adoptAfterReclaim()
  }

  // A reading host follows the file and takes over once the other host has gone.
  const refresh = async () => {
    await load()
    const hadHolder = holder !== undefined
    let synced = false
    if (hadHolder) {
      claimLock()
      if (holder === undefined) {
        warnedReadOnly = false
        const { foldedOpenParts } = adopt(readFileState())
        notifyStoreSync()
        const storageMigrated = !stopped && stuck === undefined ? await runStorageMigrations() : false
        void retireParts()
        if ((foldedOpenParts || storageMigrated) && !(state.retiredParts?.length > 0) && stuck === undefined && !stopped) {
          void save().catch(error => warn('ds-bot: saving the migrated Bot team failed: %s', error))
        }
        if (teamWriteAccess() === 'locked') {
          warn('ds-bot: the other dsh has closed; this one now saves the Bot team')
        }
        if (!stopped && stuck === undefined) {
          void rt.adoptLiveWork?.({ lazy: true }).catch(error => warn('ds-bot: adopting work after lock takeover failed: %s', error))
        }
        return
      }
    } else if (!lockBroken && !ownsLock()) {
      // A cached "writer" is stale once the lock file no longer names this host:
      // another dsh may have taken it over, or the file may just be gone. Re-claim
      // and re-check instead of trusting the flag.
      claimLock()
      if (lockBroken) {
        emitWriteLeaseIfChanged()
        return
      }
      if (holder === undefined) {
        await reclaimHeld()
        notifyStoreSync()
        return
      }
      warn('ds-bot: %s', readOnly())
      synced = true
    }
    if (adopting !== undefined) {
      await adopting
      notifyStoreSync()
      return
    }
    if (stuck !== undefined || holder !== undefined) {
      const epochBefore = lockEpoch
      const readOnlyBefore = readOnly()
      const currentStamp = await stampAsync()
      if (adopting === undefined && !stopped && lockEpoch === epochBefore && readOnly() === readOnlyBefore && currentStamp !== seen) {
        const snapshot = await readFileStateAsync()
        if (adopting === undefined && !stopped && lockEpoch === epochBefore && readOnly() === readOnlyBefore) {
          const next = await prepareReadStateAsync(snapshot)
          if (adopting === undefined && !stopped && lockEpoch === epochBefore && readOnly() === readOnlyBefore) {
            seen = next.seen
            stuck = next.stuck
            adopt(next.state)
            synced = true
          }
        }
      }
    }
    if (synced) notifyStoreSync()
  }

  const warnReadOnly = () => {
    if (!warnedReadOnly) {
      warnedReadOnly = true
      warn('ds-bot: not saving the Bot team: %s', readOnly())
    }
    return false
  }
  const writable = () => {
    if (stuck !== undefined) return warnReadOnly()
    if (lockBroken) return true
    if (holder === undefined && ownsLock()) return true
    // Lost the lock: retake it when nobody else holds it (its file was deleted), else
    // another host took it over and this one stops writing.
    if (holder === undefined) {
      claimLock()
      if (holder === undefined) {
        // A changed file is adopted first; the save queues behind that adopt.
        const pending = reclaimHeld()
        if (pending !== undefined) void pending.catch(() => {})
        return true
      }
    }
    return warnReadOnly()
  }

  const adoptedSaveError = () => Object.assign(
    new Error('This host cannot save the Bot team: external team state replaced the pending change'),
    { code: 'ELOCKLOST' },
  )

  let queued
  const save = ({ required = false, stage, commit, lease, beforeCommit, syncRename = false, requireDurable = false } = {}) => {
    if (stopped) return required || lease !== undefined ? Promise.reject(new Error('The Bot team cannot be saved after this host stopped.')) : writing
    if (lease !== undefined) {
      try { assertTeamWriteLease(lease) } catch (error) { return Promise.reject(error) }
    }
    indexSessions()
    // A reading host keeps the file's revision, so its window does not skip the next change.
    if (!writable()) return required ? Promise.reject(new Error(`This host cannot save the Bot team: ${readOnly()}`)) : writing
    // If reclaiming the lock or an earlier check queued an external-state adoption,
    // a required save's pre-adopt mutation is superseded and must never report success
    // by riding the write of the adopted state (#2576).
    if ((required || lease !== undefined) && adopting !== undefined) {
      const rejectSuperseded = () => {
        const ro = readOnly()
        if (ro !== undefined) throw new Error(`This host cannot save the Bot team: ${ro}`)
        throw adoptedSaveError()
      }
      return adopting.then(rejectSuperseded, rejectSuperseded)
    }
    const epoch = lockEpoch
    const serial = lockLeaseSerial
    const settle = result => {
      if (result?.skipped !== undefined && required) throw new Error(`This host cannot save the Bot team: ${result.skipped}`)
      if (required && (lockEpoch !== epoch || result?.epoch !== epoch)) throw adoptedSaveError()
      return result
    }
    // Transactional saves serialize on `writing` with their own dedicated write step,
    // never joining or letting concurrent `save()` calls coalesce onto uncommitted state.
    // A durability barrier is transactional by nature: joining it onto a queued write
    // would settle it on a flush timing the caller cannot tie to its own mutation.
    if (typeof stage === 'function' || typeof commit === 'function' || lease !== undefined || typeof beforeCommit === 'function' || requireDurable === true) {
      queued = undefined
      // Each transactional write settles on its own job. The previous
      // implementation kept the chain on `writing` but compared `queued === job`
      // against an undefined job, so two staged writes could interleave.
      const job = queueWrite({
        stage,
        commit,
        beforeCommit,
        syncRename,
        requireDurable,
        expectedEpoch: required ? epoch : undefined,
        expectedSerial: required && !lockBroken ? serial : undefined,
        lease,
      })
      return job.then(settle)
    }
    // A save made while another waits in the queue joins it: that write takes its
    // snapshot when it runs, so it already holds this caller's change.
    const joined = queued !== undefined
    queued ??= queueWrite()
    // A caller that joined would have had a write of its own, so a shared write
    // that failed (e.g. a rename blocked on Windows) gets one more try for it. Not
    // once an adopt replaced or is about to replace the state: that state lacks the
    // caller's change, and writing it must not settle a required save.
    const replaced = () => adopting !== undefined || lockEpoch !== epoch
    return queued.then(settle, error => {
      if (!joined || error?.code === 'ELOCKLOST' || stopped || replaced() || !writable() || replaced()) throw error
      queued ??= queueWrite()
      return queued.then(settle)
    })
  }
  const queueWrite = ({ stage, commit, beforeCommit, syncRename = false, requireDurable = false, expectedEpoch, expectedSerial, lease } = {}) => {
    let job
    // Serialize every write (including staged transactions) on the same chain:
    // the chain assignment below must happen synchronously, before any other
    // caller can read `writing`.
    const run = writing.then(async () => {
      if (queued === job) queued = undefined
      // Re-check writability once the queued write runs: an adopt queued before
      // it may have made this host read-only (e.g. a file a newer DS Bot wrote).
      if (stuck !== undefined || holder !== undefined) {
        warnReadOnly()
        return { skipped: readOnly(), epoch: lockEpoch, durable: false }
      }
      if (lease !== undefined) assertTeamWriteLease(lease)
      if (expectedEpoch !== undefined && lockEpoch !== expectedEpoch) {
        throw adoptedSaveError()
      }
      if (expectedSerial !== undefined && !lockBroken && lockLeaseSerial !== expectedSerial) {
        throw leaseLockLostError()
      }
      // The snapshot is taken here, so a save made while an adopt was pending
      // writes the adopted state, not the stale one it had. For transactional
      // writes, stage -> snapshot -> revert happens synchronously before any I/O
      // so concurrent readers and queued saves never observe uncommitted edits.
      const epoch = lockEpoch
      let snapshot
      if (typeof stage === 'function') {
        const prevRevision = state.revision
        const prevExchanges = state.exchanges
        const revert = stage()
        try {
          state.revision = prevRevision + 1
          if (state.exchanges.length > MAX_EXCHANGES) state.exchanges = state.exchanges.slice(-MAX_EXCHANGES)
          snapshot = JSON.stringify(state)
        } finally {
          state.revision = prevRevision
          state.exchanges = prevExchanges
          revert?.()
        }
      } else {
        state.revision += 1
        if (state.exchanges.length > MAX_EXCHANGES) state.exchanges = state.exchanges.slice(-MAX_EXCHANGES)
        snapshot = JSON.stringify(state)
      }
      const temp = `${statePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
      try {
        await mkdir(home, { recursive: true })
        const ensureLock = () => {
          if (lease !== undefined) assertTeamWriteLease(lease)
          if (lockEpoch !== epoch) throw adoptedSaveError()
          if (expectedSerial !== undefined && !lockBroken && lockLeaseSerial !== expectedSerial) {
            throw leaseLockLostError()
          }
          if (typeof beforeCommit === 'function') beforeCommit()
          if (lockBroken) return
          const owned = ownsLock()
          // An outside edit under this host's lock goes through the adopt step
          // instead of being written over; a removed file is just written again.
          const currentStamp = owned ? stamp() : ''
          const changed = owned && currentStamp !== '' && currentStamp !== seen
          if (changed) void adoptAfterReclaim().catch(() => {})
          // A different epoch means an adopt replaced the state this snapshot was
          // taken from — another host's writes, or an outside edit it adopted.
          if (!owned || changed || lockEpoch !== epoch) {
            const error = new Error(changed ? 'ds-bot: the Bot team file changed under this host\'s lock' : 'ds-bot lost the state lock to another dsh')
            error.code = 'ELOCKLOST'
            throw error
          }
        }
        ensureLock()
        // Flushed before the rename: after a crash or power loss, a renamed file whose
        // data never reached the disk can come back empty, and an empty state.json loads
        // as an empty team (#2238).
        await writeFile(temp, snapshot, { encoding: 'utf8', flush: true })
        ensureLock()
        // `seen` must stamp the identity of the file this write publishes, captured
        // through `fh.stat()` on a handle of the flushed temp file BEFORE the rename:
        // rename(2) carries dev, inode, mtime and size over unchanged, so this is
        // exactly the stamp the published file will bear, provably tied to the bytes
        // this write flushed. Stamping `statePath` after the rename — even guarded by
        // a dev:ino match — would leave a race window in which an IN-PLACE outside
        // overwrite of state.json (same inode, new mtime/size) gets falsely adopted
        // as this host's own write, hiding the external change from every later
        // stamp() comparison. A failed temp stat must NOT fall back to that re-stat:
        // it reopens exactly the race window, so the write itself fails instead
        // (before anything is published — the error keeps its honest "never written"
        // meaning).
        const published = await openFile(temp, 'r').then(async fh => {
          try {
            return await fh.stat()
          } finally {
            await fh.close().catch(() => {})
          }
        })
        let committed = false
        const applyCommit = () => {
          if (committed) return
          committed = true
          if (typeof stage === 'function' || typeof commit === 'function') {
            state.revision += 1
            if (state.exchanges.length > MAX_EXCHANGES) state.exchanges = state.exchanges.slice(-MAX_EXCHANGES)
            commit?.()
            indexSessions()
          }
        }
        const sync = lease !== undefined || syncRename === true
        await replaceFile(temp, statePath, ensureLock, { sync, onReplaced: sync ? applyCommit : undefined })
        applyCommit()
        // The pre-rename stamp is final: rename(2) preserves dev, inode, mtime
        // and size, so refreshing it from statePath after the rename could only
        // ever re-observe the same file — or, in the race the stamp exists to
        // close, an in-place outside overwrite sharing the inode. There is no
        // correct refresh, so there is none: whatever lands at statePath after
        // the rename and differs in mtime or size is an external change the
        // next stamp() comparison detects.
        seen = formatStamp(published)
        // Durability, not correctness, is at stake past this point: the new
        // state.json is already published atomically and every caller's commit
        // landed, so a directory-fsync failure must NOT roll anything back — a
        // transactional caller (im account swap) that treats the failure as
        // "nothing was written" would roll credentials and memory back while
        // disk already carries the committed state, a half-rollback across
        // stores. The owed fsync covers only the rename's directory entry
        // surviving power loss. An ordinary save warns and keeps the write
        // committed (the next save's directory sync covers the same entry);
        // a `requireDurable` save instead rejects with `published: true` —
        // the commit stands in memory and on disk, and the caller must abort
        // whatever step the barrier guarded, NEVER roll back the write.
        // The barrier is strict about the platform no-op: on POSIX a directory
        // fsync that cannot even be attempted (EINVAL/ENOTSUP/...) is an
        // unproven barrier and rejects exactly like a real flush failure —
        // `syncDirRequired` throws EDURABILITY for both. Only Windows degrades,
        // because directory durability does not exist there at all.
        let durable = false
        let flushError
        try {
          durable = requireDurable === true
            ? await syncDirRequired(dirname(statePath)) === true
            : await syncDir(dirname(statePath)) === true
        } catch (error) {
          flushError = error
        }
        rt.capabilitiesStateSaved?.()
        for (const listener of savedListeners) {
          try { listener() } catch (error) { warn('ds-bot: saved listener failed: %s', error) }
        }
        if (lateSeedRetryAfterSave && !lateSeedInFlight && pendingDefaultToolIds(state).length) {
          if (lateSeedTimer !== null) {
            clearTimeout(lateSeedTimer)
            lateSeedTimer = null
          }
          scheduleLateDefaultSeed(10)
        }
        if (flushError !== undefined) {
          if (requireDurable === true) {
            const error = Object.assign(
              new Error(`ds-bot: the Bot team file is saved but could not be proven durable: ${flushError?.message ?? flushError}`),
              { code: 'EDURABILITY', published: true, durable: false, cause: flushError },
            )
            throw error
          }
          warn('ds-bot: the Bot team file is saved but its directory could not be flushed, so a power loss before the next save may lose this write: %s', flushError)
        }
        return { epoch, durable }
      } catch (error) {
        await unlink(temp).catch(() => {})
        throw error
      }
    })
    // Assign the chain BEFORE the job promise is returned, so the next save
    // that starts synchronously after this one chains behind this write.
    job = run.catch(error => {
      // A `published` error already carries the write's real outcome (committed
      // on disk, durability unproven); repeating it as a write failure would
      // read exactly like the rollback-inducing failure it is not.
      if (error?.retryStage !== true && error?.published !== true) warn('ds-bot: state write failed: %s', error)
      throw error
    })
    writing = job.catch(() => {})
    return job
  }

  const teamWriteAccess = () => {
    if (stopped || readOnly() !== undefined) return undefined
    if (lockBroken) return 'unlocked'
    return ownsLock() ? 'locked' : undefined
  }

  const teamWriteLease = () => {
    const access = teamWriteAccess()
    if (access === undefined) return undefined
    return Object.freeze({
      epoch: lockEpoch,
      serial: access === 'locked' ? lockLeaseSerial : 0,
      access,
    })
  }

  const leaseLockLostError = () => Object.assign(
    new Error('ds-bot lost the state lock to another dsh'),
    { code: 'ELOCKLOST' },
  )

  // Synchronous lease fence for state-adjacent durable writers such as coordination.sqlite,
  // secrets.json, ledger books, and memory commits. The lease is valid only for the exact
  // state epoch and continuous lock ownership it was captured under; on filesystems where
  // the lock itself is unusable, the state epoch is still enforced and the existing unlocked
  // fallback remains.
  const assertTeamWriteLease = (lease, context) => {
    const suffix = typeof context === 'string' && context !== '' ? ` (${context})` : ''
    if (stopped) {
      throw Object.assign(new Error(`The Bot team cannot be written after this host stopped${suffix}.`), { code: 'ELOCKLOST' })
    }
    const reason = readOnly()
    if (reason !== undefined) {
      throw Object.assign(new Error(`This host cannot write the Bot team${suffix}: ${reason}`), { code: 'bot/read-only' })
    }
    if (!lease) {
      throw Object.assign(new Error(`ds-bot lost the state lock to another dsh${suffix}`), { code: 'ELOCKLOST' })
    }
    if (lease.epoch !== lockEpoch) {
      throw Object.assign(new Error(`This host cannot save the Bot team${suffix}: external team state replaced the pending change`), { code: 'ELOCKLOST' })
    }
    if (lease.access === 'unlocked') {
      if (!lockBroken) {
        throw Object.assign(new Error(`ds-bot lost the state lock to another dsh${suffix}`), { code: 'ELOCKLOST' })
      }
      return
    }
    if (lease.access !== 'locked') {
      throw Object.assign(new Error(`ds-bot lost the state lock to another dsh${suffix}`), { code: 'ELOCKLOST' })
    }
    if (lease.serial !== lockLeaseSerial || lockBroken || !ownsLock()) {
      throw Object.assign(new Error(`ds-bot lost the state lock to another dsh${suffix}`), { code: 'ELOCKLOST' })
    }
  }

  ctx.effect(() => () => {
    stopped = true
    clearTimeout(waitingForSchedules)
    if (lateSeedTimer !== null) {
      clearTimeout(lateSeedTimer)
      lateSeedTimer = null
    }
    if (typeof disposeLateSeedListener === 'function') disposeLateSeedListener()
    emitWriteLeaseIfChanged()
    return Promise.allSettled([writing, retiring, sweeping, ...noteOps.values(), ...activePreloads, ...noteReads.values()]).finally(() => {
      lockOwned = false
      lock.release()
    })
  }, 'ds-bot: state lock')

  const botOf = id => (id === undefined ? undefined : own(state.bots, id))
  // A group's own Session moves on to a fresh part when the group's folder no longer
  // matches the one it was made in (parts.js), like a Bot's own chat: `room.id` stays
  // the first Session's id and `room.sessionId` the current one, so the group keeps
  // one identity while its Session moves. `roomOwners` maps the current Session.
  const roomOf = id => (id === undefined ? undefined : own(state.rooms, id) ?? own(state.rooms, roomOwners.get(id)))
  const isMain = id => id !== undefined && state.mainBotIds.includes(id)

  // Group Sessions. A member speaks in each group from a hidden Session of its own,
  // `room.sessions[botId]`, that renders the same system prompt and tools as its own
  // chat: the provider's prefix cache is shared, and a group turn never re-reads the
  // member's private context. Created on the member's first turn in the group.
  //
  // Segments. A long conversation moves to a fresh Session at a context line (see
  // parts.js), and a group's own Session to a fresh part when the group's folder
  // changes. A Bot's id is the Session id of its first own-chat segment and never
  // changes; `bot.sessionId` is the current one, and `room.sessionId` the group's.
  // Earlier segments, of the own chat (`bot.segments`), of each group Session
  // (`room.segments[botId]`) and of the group's own Session (`room.parts`), are
  // archived and stay readable.
  /** @type {Map<string, string>} */
  const chatOwners = new Map()
  /** @type {Map<string, {botId:string, taskId:string, roomId?:string, preservePrefix?:boolean}>} */
  const taskOwners = new Map()
  /** @type {Map<string, string>} */
  const cacheAffinityRoots = new Map()
  const cacheAffinityOf = (id) => {
    const sid = sessionIdOf(id)
    if (sid === undefined) return undefined
    return cacheAffinityRoots.get(sid)
  }
  const setCacheAffinity = (id, rootId) => {
    const sid = sessionIdOf(id)
    if (sid === undefined) return
    const resolved = cacheAffinityOf(rootId) ?? sessionIdOf(rootId)
    if (resolved === undefined || resolved === sid) cacheAffinityRoots.delete(sid)
    else cacheAffinityRoots.set(sid, resolved)
  }
  const forgetCacheAffinity = (id) => {
    const sid = sessionIdOf(id)
    if (sid !== undefined) cacheAffinityRoots.delete(sid)
  }
  /** @type {Map<string, {botId:string, roomId:string}>} */
  const groupOwners = new Map()
  /** @type {Map<string, string>} */
  const roomOwners = new Map()
  /** @type {Map<string, {threadId:string, botId:string, callerId?:string, threadKey?:string, role:'root'|'sub', rootWorkId?:string, sessionEpoch:number, createdAt?:number}>} */
  const externalOwners = new Map()
  /** @type {Map<string, {threadId:string, botId?:string, role:'root'|'sub', rootWorkId?:string}>} */
  const externalPastOwners = new Map()
  /** @type {Map<string, {botId?:string, roomId?:string}>} */
  const pastOwners = new Map()
  const MAX_EXTERNAL_THREADS_PER_BOT = 64
  const MAX_EXTERNAL_SEGMENTS_PER_THREAD = 32
  const EXTERNAL_ARCHIVED_TTL_MS = 14 * 24 * 60 * 60 * 1000
  const pruneExternalSessions = (nowMs = Date.now()) => {
    if (!state.externalSessions || typeof state.externalSessions !== 'object' || Array.isArray(state.externalSessions)) {
      state.externalSessions = {}
      return true
    }
    let changed = false
    const prunedSids = new Set()
    const collectEntrySids = (rec) => {
      const sid = sessionIdOf(rec?.sessionId)
      if (sid !== undefined) prunedSids.add(sid)
      for (const seg of Array.isArray(rec?.segments) ? rec.segments : []) {
        const segSid = sessionIdOf(seg?.sessionId)
        if (segSid !== undefined) prunedSids.add(segSid)
      }
    }
    const byBot = new Map()
    for (const [key, rec] of Object.entries(state.externalSessions)) {
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
        delete state.externalSessions[key]
        changed = true
        continue
      }
      if (Array.isArray(rec.segments) && rec.segments.length > MAX_EXTERNAL_SEGMENTS_PER_THREAD) {
        const currentSid = sessionIdOf(rec?.sessionId)
        for (const seg of rec.segments.slice(0, -MAX_EXTERNAL_SEGMENTS_PER_THREAD)) {
          const segSid = sessionIdOf(seg?.sessionId)
          if (segSid !== undefined && segSid !== currentSid) prunedSids.add(segSid)
        }
        rec.segments = rec.segments.slice(-MAX_EXTERNAL_SEGMENTS_PER_THREAD)
        changed = true
      }
      if (rec.archivedAt != null && Number.isFinite(rec.archivedAt) && nowMs - rec.archivedAt > EXTERNAL_ARCHIVED_TTL_MS) {
        collectEntrySids(rec)
        delete state.externalSessions[key]
        changed = true
        continue
      }
      const botId = sessionIdOf(rec.botId)
      if (botId === undefined || !Object.hasOwn(state.bots, botId)) {
        collectEntrySids(rec)
        delete state.externalSessions[key]
        changed = true
        continue
      }
      let list = byBot.get(botId)
      if (list === undefined) { list = []; byBot.set(botId, list) }
      list.push({ key, rec })
    }
    for (const list of byBot.values()) {
      if (list.length <= MAX_EXTERNAL_THREADS_PER_BOT) continue
      const archived = list
        .filter(item => item.rec.archivedAt != null)
        .sort((a, b) => (Number(a.rec.archivedAt) || 0) - (Number(b.rec.archivedAt) || 0))
      let overflow = list.length - MAX_EXTERNAL_THREADS_PER_BOT
      for (const item of archived) {
        if (overflow <= 0) break
        collectEntrySids(item.rec)
        delete state.externalSessions[item.key]
        overflow -= 1
        changed = true
      }
    }
    if (prunedSids.size > 0 && readOnly() === undefined && typeof ctx.workspaceRegistry?.archiveSession === 'function') {
      for (const sid of prunedSids) {
        void ctx.workspaceRegistry.archiveSession(sid, { stopActivity: true }).catch(() => {})
      }
    }
    return changed
  }
  const liveExternalSessionIds = (botId) => {
    const out = []
    for (const [sid, owner] of externalOwners.entries()) {
      if (botId === undefined || owner.botId === botId) out.push(sid)
    }
    return out
  }
  const chatOf = botId => sessionIdOf(botOf(botId)?.sessionId) ?? botId
  const sessionOfRoom = room => (room === undefined ? undefined : sessionIdOf(room.sessionId) ?? room.id)
  // DSH turns away every step of an archived Session and every task aimed at it, so a
  // Session the team speaks from now leaves the archive: an earlier open of an old part
  // could leave one there, and DSH's own Session list can archive one. Earlier parts
  // stay archived.
  let restoring
  const restoreCurrent = () => {
    const registry = ctx.workspaceRegistry
    if (restoring !== undefined || readOnly() !== undefined || typeof registry?.unarchiveSession !== 'function') return
    let archived
    try {
      archived = new Set(registry.archivedSessionIds ?? [])
    } catch {
      return
    }
    const held = [...chatOwners.keys(), ...groupOwners.keys(), ...roomOwners.keys(), ...externalOwners.keys()].filter(id => archived.has(id))
    if (held.length === 0) return
    // A room deleteRoom() is carrying out archives its Sessions BEFORE the room record
    // leaves the state, so an overlapping save() indexes the still-present room and
    // would resurrect every Session it just archived — deletion then finishes with a
    // live, un-archived Session behind. Sessions of a room on its way out stay down:
    // deleteRoom re-archives them once the record is gone (and this lookup can no
    // longer fire), and if the deletion itself fails, the room leaves the deleting set
    // and the next save takes the Sessions back out for the retry.
    const isSessionRestorable = (sessionId) => {
      if (!chatOwners.has(sessionId) && !groupOwners.has(sessionId) && !roomOwners.has(sessionId) && !externalOwners.has(sessionId)) return false
      const deletingRooms = rt.deletingRooms
      if (deletingRooms instanceof Set && deletingRooms.size > 0) {
        const direct = roomOwners.get(sessionId)
        if (direct !== undefined && deletingRooms.has(direct)) return false
        const owner = groupOwners.get(sessionId)
        if (owner?.roomId !== undefined && deletingRooms.has(owner.roomId)) return false
      }
      return true
    }
    const restorable = held.filter(isSessionRestorable)
    if (restorable.length === 0) return
    restoring = (async () => {
      for (const sessionId of restorable) {
        // Re-check right before each `unarchiveSession` call so a room that entered
        // `deleteRoom()` (or left `state.rooms`) while earlier items awaited is never
        // un-archived after deletion starts.
        if (!isSessionRestorable(sessionId)) continue
        await registry.unarchiveSession(sessionId)
          .then(() => warn('ds-bot: current Session %s was archived in DSH; taken back out', sessionId))
          .catch(error => warn('ds-bot: current Session %s is archived in DSH and could not be taken out: %s', sessionId, error))
      }
    })().finally(() => { restoring = undefined })
  }
  const waitForRestore = () => restoring ?? Promise.resolve()
  const indexSessions = () => {
    chatOwners.clear()
    taskOwners.clear()
    cacheAffinityRoots.clear()
    groupOwners.clear()
    roomOwners.clear()
    externalOwners.clear()
    externalPastOwners.clear()
    pastOwners.clear()
    const indexPast = (segments, owner) => {
      if (!Array.isArray(segments)) return
      for (const segment of segments) {
        const sid = sessionIdOf(segment?.sessionId)
        if (sid !== undefined) pastOwners.set(sid, owner)
      }
    }
    for (const [id, bot] of Object.entries(state.bots)) {
      const botId = sessionIdOf(bot?.id) ?? sessionIdOf(id)
      if (botId === undefined) continue
      indexPast(bot.segments, { botId })
      const currentSid = chatOf(botId)
      if (sessionIdOf(currentSid) !== undefined) {
        chatOwners.set(currentSid, botId)
        if (sessionIdOf(bot.cacheAffinitySessionId) === currentSid) {
          setCacheAffinity(currentSid, bot.cacheAffinityId)
        }
      }
      // Background tasks keep their own stable records. Only
      // active tasks stay in chatOwners/taskOwners; settled tasks move to pastOwners
      // so folder/engine/model sweeps do not wake them again.
      for (const task of bot.tasks ?? []) {
        const taskSid = sessionIdOf(task?.sessionId)
        const roomMeta = typeof task?.roomId === 'string' && task.roomId !== '' ? { roomId: task.roomId } : {}
        if (taskSid !== undefined) {
          if (isActiveTask(task)) {
            chatOwners.set(taskSid, botId)
            const preservePrefix = sessionIdOf(task?.forkedPrefixSessionId) === taskSid
              || (task?.forkedPrefixSessionId === undefined
                && task?.origin === 'fg-handoff'
                && (task?.segments?.length ?? 0) === 0)
            taskOwners.set(taskSid, { botId, taskId: task.id, ...roomMeta, ...(preservePrefix ? { preservePrefix: true } : {}) })
            if (preservePrefix && sessionIdOf(task?.cacheAffinityId) !== undefined) {
              setCacheAffinity(taskSid, task.cacheAffinityId)
            }
          } else {
            pastOwners.set(taskSid, { botId, ...roomMeta })
          }
        }
        indexPast(task?.segments, { botId, ...roomMeta })
      }
    }
    for (const [id, room] of Object.entries(state.rooms)) {
      const roomId = sessionIdOf(room?.id) ?? sessionIdOf(id)
      if (roomId === undefined) continue
      const sessionId = sessionOfRoom(room)
      if (sessionId !== undefined) roomOwners.set(sessionId, roomId)
      indexPast(room.parts, { roomId })
      for (const [botId, segments] of Object.entries(room.segments ?? {})) indexPast(segments, { botId, roomId })
      for (const [botId, sessionId] of Object.entries(room.sessions ?? {})) {
        const sid = sessionIdOf(sessionId)
        if (sid !== undefined) groupOwners.set(sid, { botId, roomId })
      }
    }
    const hasDesktopOrPastConflict = sid => (
      chatOwners.has(sid) || taskOwners.has(sid) || groupOwners.has(sid) || roomOwners.has(sid) || pastOwners.has(sid)
    )
    const extEntries = state.externalSessions && typeof state.externalSessions === 'object' && !Array.isArray(state.externalSessions)
      ? Object.entries(state.externalSessions)
      : []
    const orderedExtEntries = extEntries
      .filter(([, rec]) => rec && typeof rec === 'object' && !Array.isArray(rec))
      .sort((a, b) => {
        const aArchived = a[1].archivedAt != null ? 1 : 0
        const bArchived = b[1].archivedAt != null ? 1 : 0
        if (aArchived !== bArchived) return aArchived - bArchived
        return (Number(b[1].updatedAt) || 0) - (Number(a[1].updatedAt) || 0)
      })
    for (const [key, rec] of orderedExtEntries) {
      const threadId = sessionIdOf(rec.threadId) ?? sessionIdOf(key)
      const botId = sessionIdOf(rec.botId)
      if (threadId === undefined || botId === undefined) continue
      const role = rec.role === 'sub' ? 'sub' : 'root'
      const rootWorkId = sessionIdOf(rec.rootWorkId)
      const pastMeta = { threadId, botId, role, ...(rootWorkId !== undefined ? { rootWorkId } : {}) }
      const currentSid = sessionIdOf(rec.sessionId)
      const isArchived = rec.archivedAt != null || botOf(botId) === undefined
      if (Array.isArray(rec.segments)) {
        for (const segment of rec.segments) {
          const segSid = sessionIdOf(segment?.sessionId)
          if (segSid === undefined || segSid === currentSid) continue
          if (hasDesktopOrPastConflict(segSid)) {
            warn('ds-bot: ignoring external segment %s for thread %s: session conflicts with team session', segSid, threadId)
            continue
          }
          if (!externalOwners.has(segSid)) externalPastOwners.set(segSid, pastMeta)
        }
      }
      if (currentSid === undefined) continue
      if (hasDesktopOrPastConflict(currentSid)) {
        warn('ds-bot: ignoring external session %s for thread %s: session conflicts with team session', currentSid, threadId)
        continue
      }
      if (isArchived) {
        if (!externalOwners.has(currentSid)) externalPastOwners.set(currentSid, pastMeta)
        continue
      }
      if (externalOwners.has(currentSid)) {
        warn('ds-bot: ignoring duplicate external session %s for thread %s', currentSid, threadId)
        continue
      }
      externalOwners.set(currentSid, {
        threadId,
        botId,
        ...(sessionIdOf(rec.callerId) !== undefined ? { callerId: rec.callerId } : {}),
        ...(sessionIdOf(rec.threadKey) !== undefined ? { threadKey: rec.threadKey } : {}),
        role,
        ...(rootWorkId !== undefined ? { rootWorkId } : {}),
        sessionEpoch: Number.isInteger(rec.sessionEpoch) ? rec.sessionEpoch : 0,
        ...(Number.isFinite(rec.createdAt) ? { createdAt: rec.createdAt } : {}),
      })
    }
    rt.syncScopedTools?.()
    rt.syncJobOwners?.()
    restoreCurrent()
  }
  const ownershipSource = {
    get state() { return state },
    botOf,
    roomOf,
    sessionOfRoom,
    chatOwners,
    taskOwners,
    groupOwners,
    roomOwners,
    externalOwners,
    externalPastOwners,
    pastOwners,
    get isLocalAgentRef() { return rt.isLocalAgentRef },
  }
  const ownershipTarget = () => (rt.chatOwners !== undefined ? rt : ownershipSource)
  const resolveSession = id => resolveBotSession(ownershipTarget(), id)
  // The Bot a Session speaks for: its own chat, active task, group Session, external thread, or an
  // earlier segment of any of them.
  const selfOf = (id) => {
    const { kind, botId } = resolveSessionOwnership(ownershipTarget(), id)
    return (kind === 'chat' || kind === 'group' || kind === 'task' || kind === 'external' || kind === 'past') ? botId : undefined
  }
  // A Session where the Bot speaks now (own chat, active task, group member Session, or active external thread),
  // as opposed to an archived segment or room relay.
  const isBotSession = (id) => {
    const { kind } = resolveSessionOwnership(ownershipTarget(), id)
    return kind === 'chat' || kind === 'group' || kind === 'task' || kind === 'external'
  }
  // Any Session owned by the team (current or archived): Bot chats, active or settled tasks,
  // hidden group member Sessions, group room Sessions, and earlier segments/parts of any of them.
  const isTeamSession = (id) => resolveSessionOwnership(ownershipTarget(), id).kind !== 'none'
  const roomsOf = botId => (botId === undefined ? [] : Object.values(state.rooms).filter(room => Array.isArray(room?.members) && room.members.includes(botId)))
  const groupSessionsOf = botId => Object.values(state.rooms).map(room => room.sessions?.[botId]).filter(Boolean)
  const hasGroupVaultHistory = botId => groupSessionsOf(botId).length > 0
    || Object.values(state.rooms).some(room => room.segments?.[botId]?.length > 0)
    || (botOf(botId)?.tasks ?? []).some(task => typeof task?.roomId === 'string' && task.roomId !== ''
      && (sessionIdOf(task.sessionId) !== undefined || task.segments?.some(segment => sessionIdOf(segment?.sessionId) !== undefined)))
  const dropGroupSession = (room, botId) => {
    rt.clearGroupPresented?.(room.id, botId)
    if (room.memberDirs !== undefined) delete room.memberDirs[botId]
    const sessionId = room.sessions?.[botId]
    if (sessionId !== undefined) {
      // Resolve live round waiters before removing groupOwners so waitersOf matches by (botId, roomId) too.
      rt.abortRoomWaiters?.(sessionId, { left: true })
      delete room.sessions[botId]
    }
    const segments = room.segments?.[botId] ?? []
    const segIds = segments.map(segment => segment?.sessionId).filter(Boolean)
    rt.cancelGroupSecretRequests?.(room.id, botId, sessionId === undefined ? segIds : [...segIds, sessionId])
    for (const segId of segIds) {
      delete state.switching[segId]
      rt.renewMemory?.(segId)
      rt.forgetSessionParts?.(segId)
      rt.forgetSessionTurn?.(segId)
      rt.forgetHeldSteps?.(segId)
      rt.forgetSessionModel?.(segId)
      void ctx.workspaceRegistry.archiveSession(segId, { stopActivity: true }).catch(() => {})
    }
    const notesDeleted = segIds.length > 0 ? deleteSegmentNotes(segIds) : Promise.resolve()
    if (room.segments !== undefined) delete room.segments[botId]
    if (room.cleanFloor !== undefined) delete room.cleanFloor[botId]
    const cleanup = () => {
      void rt.purgeGroupTombstones?.(botId)?.catch(error => rt.warn('ds-bot: could not purge group vault history: %s', error?.code ?? error?.name))
      return notesDeleted
    }
    if (sessionId === undefined) return cleanup()
    delete state.switching[sessionId]
    if (state.questions !== undefined) delete state.questions[sessionId]
    if (state.views !== undefined) delete state.views[sessionId]
    if (state.resolvedViews !== undefined) delete state.resolvedViews[sessionId]
    if (state.closedCards !== undefined) delete state.closedCards[sessionId]
    if (state.closedCardSeqs !== undefined) delete state.closedCardSeqs[sessionId]
    groupOwners.delete(sessionId)
    rt.cancelApprovals?.(sessionId)
    rt.renewMemory?.(sessionId)
    rt.forgetSessionParts?.(sessionId)
    rt.forgetSessionTurn?.(sessionId)
    rt.forgetHeldSteps?.(sessionId)
    rt.forgetSessionModel?.(sessionId)
    // A plain archive refuses a running Session, which would go on working for a group
    // that no longer has it.
    void ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true }).catch(() => {})
    return cleanup()
  }
  // A group Session DSH can no longer open is set aside; the member's earlier parts in
  // the group stay, and its next turn there starts a new Session.
  const retireGroupSession = (room, botId) => {
    const sessionId = room.sessions?.[botId]
    if (sessionId === undefined) return
    rt.cancelGroupSecretRequests?.(room.id, botId, [sessionId, ...(room.segments?.[botId] ?? []).map(part => part.sessionId)])
    delete room.sessions[botId]
    if (room.seen) delete room.seen[botId]
    const bot = botOf(botId)
    if (bot?.blocked?.roomId === room.id && bot.blocked.sessionId === sessionId) delete bot.blocked
    groupOwners.delete(sessionId)
    rt.cancelApprovals?.(sessionId)
    void ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true }).catch(() => {})
  }
  const findBot = (ref) => {
    if (ref === undefined) return undefined
    const byId = own(state.bots, ref)
    if (byId) return byId
    const wanted = normalize(unquote(ref)).replace(/^@/, '')
    return Object.values(state.bots).find(bot => normalize(bot.name) === wanted)
  }
  // Every group chat whose id or name matches; callers refuse an ambiguous name.
  const findRooms = (ref) => {
    if (ref === undefined || ref === null) return []
    const byId = own(state.rooms, ref)
    if (byId) return [byId]
    const wanted = normalize(unquote(ref))
    return Object.values(state.rooms).filter(room => normalize(room.name) === wanted)
  }
  const isAdminOf = (room, id) => id !== undefined && room.admin === id

  const savedListeners = new Set()
  const onSaved = (listener) => {
    savedListeners.add(listener)
    return () => savedListeners.delete(listener)
  }
  const externalRunListeners = new Set()
  const onExternalRunChanged = (listener) => {
    externalRunListeners.add(listener)
    return () => externalRunListeners.delete(listener)
  }
  const emitExternalRunChanged = (snapshot) => {
    if (!snapshot || typeof snapshot !== 'object') return
    for (const listener of externalRunListeners) {
      try { listener(snapshot) } catch (error) { warn('ds-bot: external run listener failed: %s', error) }
    }
  }

  // A question or view card closed without an answer on the card (dismissed, or
  // answered by a message) stays in the chat, read-only: by the Session where it
  // was asked, its call id and how it closed. A card answered on the card shows
  // on its reply message.
  const closeCard = (sessionId, card, outcome) => {
    rt.resolveUserQuestionWait?.({
      sessionId,
      kind: card?.view !== undefined ? 'view' : 'question',
      cardId: card?.id,
      status: outcome === 'replied' ? 'resolved' : 'cancelled',
      resolution: { outcome },
    })
    if (typeof card?.callId !== 'string') return
    const target = typeof card.callSessionId === 'string' ? card.callSessionId : sessionId
    state.closedCards[target] = { ...own(state.closedCards, target), [card.callId]: outcome }
    if (typeof card.callSeq === 'number' && Number.isInteger(card.callSeq)) {
      state.closedCardSeqs ??= {}
      state.closedCardSeqs[target] = { ...own(state.closedCardSeqs, target), [`${card.callId}@${card.callSeq}`]: outcome }
    }
  }

  Object.assign(rt, {
    state, load, save, refresh, readOnly, hasLoaded, hasExistingTeamData, retireParts, isRetiring, syncReadOnly, waitForRestore, own, onSaved, onAdopted, onWriteLeaseChanged, onExternalRunChanged, emitExternalRunChanged, closeCard,
    readSegmentNote, readSegmentNoteAsync, preloadSegmentNotes, writeSegmentNote, deleteSegmentNotes,
    teamWriteAccess, teamWriteLease, assertTeamWriteLease,
    botOf, roomOf, isMain, chatOf, sessionOfRoom, selfOf, isBotSession, isTeamSession, resolveSession,
    chatOwners, taskOwners, groupOwners, roomOwners, externalOwners, externalPastOwners, pastOwners,
    liveExternalSessionIds, pruneExternalSessions,
    cacheAffinityOf, setCacheAffinity, forgetCacheAffinity,
    groupSessionsOf, hasGroupVaultHistory, roomsOf, dropGroupSession, retireGroupSession, findBot, findRooms, isAdminOf,
  })

  if (typeof ctx.provide === 'function') {
    ctx.provide(rt.isolatedHost ? 'dkDshBotsForkRoster' : 'dsBotRoster', Object.freeze({
      botOf: id => (typeof id === 'string' && botOf(id) !== undefined ? chatOf(id) : undefined),
    }))
  }
}

// LEGACY: local-agent routes moved under the `local-` prefix (see engines.js).
// The CLI records and each Bot's model follow. The applied model is dropped, so
// the Bot's Sessions are selected again on the new route. An old `opencode/...`
// ref is also DSH's own OpenCode provider: it moves only for a Bot that ran on
// the local CLI (a CLI record for one of its Sessions) or on its "CLI default".
// The move runs once per team: afterwards a local agent is only saved under
// `local-`, so an unprefixed CLI name is a provider of that name (#2104). The
// mark is saved with the team's next write. Returns whether anything changed.
export function migrateLocalRoutes(state) {
  if (state.localRoutesMoved === true) return false
  state.localRoutesMoved = true
  let changed = false
  const ranOn = new Map() // old route -> Session ids the CLI served
  for (const [sessionId, record] of Object.entries(state.localAgents?.sessions ?? {})) {
    const next = legacyRoute(record?.route)
    if (next === undefined) continue
    if (!ranOn.has(record.route)) ranOn.set(record.route, new Set())
    ranOn.get(record.route).add(sessionId)
    record.route = next
    changed = true
  }
  const split = (ref) => {
    const at = typeof ref === 'string' ? ref.indexOf('/') : -1
    return at <= 0 ? undefined : { provider: ref.slice(0, at), model: ref.slice(at + 1) }
  }
  const sessionsOf = (bot) => {
    const ids = [bot.id, bot.sessionId, ...(bot.segments ?? []).map(segment => segment?.sessionId)]
    for (const room of Object.values(state.rooms ?? {})) {
      ids.push(room?.sessions?.[bot.id], ...(room?.segments?.[bot.id] ?? []).map(segment => segment?.sessionId))
    }
    return ids.filter(Boolean)
  }
  for (const bot of Object.values(state.bots ?? {})) {
    for (const key of ['model', 'appliedModel']) {
      const ref = split(bot[key])
      const next = legacyRoute(ref?.provider)
      if (next === undefined) continue
      const local = !AMBIGUOUS_OLD_ROUTES.has(ref.provider) || ref.model === 'default'
        || sessionsOf(bot).some(id => ranOn.get(ref.provider)?.has(id))
      if (!local) continue
      if (key === 'model' || bot.model === undefined) bot.model = `${next}/${ref.model}`
      delete bot.appliedModel
      changed = true
    }
  }
  return changed
}

// Local agents were removed in Batch 4: drop persisted `state.localAgents` and
// rebind any Bot `model` / `appliedModel` referencing a `local-*` route to the
// team's default non-local model (or leave unset so the runtime picks the default).
export function migrateRemovedLocalAgents(state) {
  let changed = false
  if (Object.hasOwn(state, 'localAgents')) {
    delete state.localAgents
    changed = true
  }
  const providerOf = (ref) => {
    const at = typeof ref === 'string' ? ref.indexOf('/') : -1
    return at <= 0 ? undefined : ref.slice(0, at)
  }
  if (isLocalAgentRoute(providerOf(state.prefs?.defaultBotModel))) {
    delete state.prefs.defaultBotModel
    changed = true
  }
  const fallbackModel = typeof state.prefs?.defaultBotModel === 'string' && state.prefs.defaultBotModel !== ''
    ? state.prefs.defaultBotModel
    : undefined
  for (const bot of Object.values(state.bots ?? {})) {
    if (!bot || typeof bot !== 'object') continue
    if (isLocalAgentRoute(providerOf(bot.model))) {
      if (fallbackModel !== undefined) bot.model = fallbackModel
      else delete bot.model
      delete bot.appliedModel
      changed = true
    } else if (isLocalAgentRoute(providerOf(bot.appliedModel))) {
      delete bot.appliedModel
      changed = true
    }
  }
  return changed
}

// Appearance, custom themes, chat backgrounds, and external secret providers (1Password)
// were removed in Batch 5: clear legacy persisted fields so stale CSS/backgrounds do not stick.
export function migrateRemovedAppearanceAndProviders(state) {
  let changed = false
  if (state.prefs && typeof state.prefs === 'object') {
    for (const key of ['appearance', 'themes', 'secretProviders']) {
      if (Object.hasOwn(state.prefs, key)) {
        delete state.prefs[key]
        changed = true
      }
    }
  }
  for (const bot of Object.values(state.bots ?? {})) {
    if (bot && typeof bot === 'object' && Object.hasOwn(bot, 'background')) {
      delete bot.background
      changed = true
    }
  }
  for (const room of Object.values(state.rooms ?? {})) {
    if (room && typeof room === 'object' && Object.hasOwn(room, 'background')) {
      delete room.background
      changed = true
    }
  }
  return changed
}

// Legacy fields removed from the live config surface: strip silently on read so old
// state.json files load cleanly and drop dead keys on next save.
export function migrateLegacyDeadFields(state) {
  let changed = false
  if (state.prefs && typeof state.prefs === 'object' && Object.hasOwn(state.prefs, 'memoryLimits')) {
    delete state.prefs.memoryLimits
    changed = true
  }
  if (Object.hasOwn(state, 'computer')) {
    delete state.computer
    changed = true
  }
  for (const bot of Object.values(state.bots ?? {})) {
    if (!bot || typeof bot !== 'object') continue
    for (const key of ['codeMode', 'browserGrants']) {
      if (Object.hasOwn(bot, key)) {
        delete bot[key]
        changed = true
      }
    }
    if (bot.computer && typeof bot.computer === 'object' && !Array.isArray(bot.computer) && Object.hasOwn(bot.computer, 'apps')) {
      delete bot.computer.apps
      changed = true
    }
  }
  return changed
}
