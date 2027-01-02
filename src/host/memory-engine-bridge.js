// The Bots-private engine never resolves a service from the DSH profile.
// Its installed, enabled instance takes over prompt guidance, step-1
// injection, post-turn extraction, compaction sync flush, panel endpoints, and
// Bot memory tools (`memory_list`, `memory_read`, `memory_write`, `memory_delete`).
// Unloading or disabling the external engine cleanly restores built-in memory.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createMemoryEngine as createEmbeddedMemoryEngine } from './embedded-memory/bots.js'
import { clearScopeMemory } from './embedded-memory/src/memory-store.js'
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { install as ensureContextRuntime } from './context-runtime.js'
import { resolveSessionOwnership } from './bot-identity.js'
import { isExternalWork } from './sharing-policy.js'
import { memoryEvidenceDigest, verifyCorroboratedEvidenceRecords } from './dream-learning.js'
import {
  HANDOFF_ACK,
  HISTORY_SCAN_PAGES,
  OWN_CHAT_LINE_MAX,
  REPLY_KIND,
} from './constants.js'
import {
  GROUP_HEADING,
  GROUP_MEMORY_SOURCE,
  MEMORY_RECALL_SOURCE,
  MEMORY_UPDATE_SOURCE,
  OWN_HEADING,
  OWN_MEMORY_SOURCE,
  SUMMARY_SYSTEM,
  askRequest,
  askSystem,
  groupSummaryRequest,
  summaryRequest,
} from './memory-copy.js'
import { MEMORY_LIMITS, cleanEntry, looksSecret, parseAsk } from './memory-entries.js'
import { importLegacyScope, inspectLegacyScope } from './memory-legacy-import.js'
import { INPUT_CONTENT_BLOCKED, normalizeFailureCode } from './overload.js'
import { splitRef, textOf, unquote } from './text.js'
import { output } from './tools.js'

const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference']
const ENGINE_INDEX_LIMIT_BYTES = 25_000
const HISTORY_READ_TIMEOUT_MS = 10_000
const QUERY_MAX_CHARS = 2_000
const SUMMARY_TEXT_MAX = 8_000
const ASK_TEXT_MAX = 2_000
const ASK_CHANGES_MAX = 20
const HISTORY_PAGE_SIZE = 30
const MAX_PERSISTED_HISTORY_IDS = 8_000
const MEMORY_MESSAGE_KINDS = new Set([
  OWN_MEMORY_SOURCE,
  GROUP_MEMORY_SOURCE,
  MEMORY_RECALL_SOURCE,
  MEMORY_UPDATE_SOURCE,
])
const GROUP_ROUND_START = /This round so far[^\n]*:\n/g
const GROUP_ROUND_EMPTY = /(?:^|\n\n)Nothing new in this round since your last message\.(?:\n\n|$)/
const GROUP_ROUND_END = /\n\n(?:Conversations the user referenced in this round:|Still at work on |Members answer this message |Called together with you:|Also in this round:|Reply with your message for the group|Reply for the group)/
const WORKER_SESSION_PREFIX = 'session-dk-worker-'
const FOREGROUND_EPISODE_GAP_MS = 30 * 60_000
const isWorkerSession = sessionId =>
  typeof sessionId === 'string' && sessionId.startsWith(WORKER_SESSION_PREFIX)
const EMBEDDED_ENGINE_ID = 'dk-dsh-mem'
const EMBEDDED_MARKER = '.embedded-engine.json'
const REGISTRY_FILE = 'registry.json'
const MAX_PENDING_DREAM_PLANS = 32
const MAX_WORKSPACE_TAG_CACHE = 256
const WORKSPACE_TAG_CACHE_TTL_MS = 60_000
const WORKTREE_GITDIR_RE = /^gitdir:\s*(.+)$/m
const embeddedCandidate = Object.freeze({
  engineId: EMBEDDED_ENGINE_ID,
  version: '0.0.2',
  embedded: true,
  createHost: adapter => createEmbeddedMemoryEngine().createHost(adapter),
})

function toAuthorParamSpec(jsonSchema) {
  const props = jsonSchema?.properties ?? {}
  const requiredSet = new Set(Array.isArray(jsonSchema?.required) ? jsonSchema.required : [])
  const spec = {}
  for (const [key, prop] of Object.entries(props)) {
    if (!prop || typeof prop !== 'object') continue
    spec[key] = {
      ...prop,
      ...(requiredSet.has(key) ? { required: true } : {}),
    }
  }
  return spec
}

function adaptEngineTool(rawDef, beforeExecute) {
  return defineTool({
    name: rawDef.name,
    description: rawDef.description,
    parameters: toAuthorParamSpec(rawDef.parameters),
    output,
    ...(typeof rawDef.isConcurrencySafe === 'function' ? { isConcurrencySafe: rawDef.isConcurrencySafe } : {}),
    ...(typeof rawDef.presentCall === 'function' ? { presentCall: rawDef.presentCall } : {}),
    async execute(args, exec) {
      const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id
      if (isWorkerSession(sessionId)) {
        throw Object.assign(new Error('Workers have no memory authorization.'), { code: 'MEMORY_SCOPE_ERROR' })
      }
      await beforeExecute?.(rawDef, args, exec)
      const result = await rawDef.execute(args, exec)
      return typeof result === 'string' ? result : JSON.stringify(result)
    },
  })
}

function extractRecallQuery(message, { group = false } = {}) {
  let raw = textOf(message?.content)
  if (raw.trim() === '') return ''
  if (message?.source?.kind === REPLY_KIND) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed?.kind === 'answer_to_pending_handoff') return ''
      const parts = []
      for (const q of parsed?.questions ?? []) if (typeof q?.question === 'string') parts.push(q.question)
      for (const a of parsed?.answers ?? []) {
        if (Array.isArray(a?.selected)) parts.push(...a.selected)
        if (typeof a?.custom === 'string') parts.push(a.custom)
      }
      if (parts.length > 0) raw = parts.join(' ')
    } catch {
      // plain text reply
    }
  }
  if (group) {
    let last
    for (const match of raw.matchAll(GROUP_ROUND_START)) last = match
    if (last !== undefined) {
      const tail = raw.slice(last.index + last[0].length)
      const end = GROUP_ROUND_END.exec(tail)
      raw = (end === null ? tail : tail.slice(0, end.index)).trim()
    } else if (GROUP_ROUND_EMPTY.test(raw)) {
      return ''
    }
  }
  if (raw.length <= QUERY_MAX_CHARS) return raw
  const head = Math.ceil(QUERY_MAX_CHARS * 0.6)
  const tail = QUERY_MAX_CHARS - head
  return `${raw.slice(0, head)}\n${raw.slice(-tail)}`
}

function isRecallTrigger(message) {
  if (message?.role !== 'user') return false
  const kind = message.source?.kind
  if (kind === 'user' || kind === 'schedule' || kind === REPLY_KIND) return true
  if (kind !== 'bot') return false
  if (message.source?.handoff === true) return false
  return message.source?.role !== 'kickoff' && message.source?.role !== 'task-handoff'
}

function slugFileFromTopic(topic, type = 'project') {
  const clean = String(topic ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, '')
  if (/^[a-z0-9_-]{1,80}$/.test(clean)) {
    return `${clean}.md`
  }
  const hash = createHash('sha256').update(String(topic ?? '')).digest('hex').slice(0, 8)
  return `${type}_${hash}.md`
}

function atomicWriteJsonSync(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${randomUUID()}.tmp`
  writeFileSync(tmp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, filePath)
}

export function install(rt) {
  const { ctx, config, home } = rt
  rt.externalMemoryEngineActive = () => Boolean(rt.externalMemoryBridge)
  if (config.memory === false) return

  let embeddedDetach = null
  let migrating = null
  let migrated = false
  let closed = false

  try {
    embeddedDetach = mountEngine(rt, embeddedCandidate)
  } catch (error) {
    rt.warn?.('ds-bot: embedded memory unavailable: %s', error?.message ?? error)
    return
  }

  const migrateAndMark = async () => {
    if (closed || rt.readOnly?.() !== undefined) return
    const memoryDir = join(home, 'memory')
    const markerPath = join(memoryDir, EMBEDDED_MARKER)
    const temporary = `${markerPath}.${randomUUID()}.tmp`
    try {
      await mkdir(memoryDir, { recursive: true, mode: 0o700 })
      await writeFile(
        temporary,
        JSON.stringify({ engineId: EMBEDDED_ENGINE_ID, version: embeddedCandidate.version }) + '\n',
        { encoding: 'utf8', mode: 0o600 },
      )
      if (closed) {
        await unlink(temporary).catch(() => {})
        return
      }
      await rename(temporary, markerPath)
    } catch (error) {
      await unlink(temporary).catch(() => {})
      throw error
    }
    const registryPath = join(home, 'plugins', 'memory', REGISTRY_FILE)
    let rawRegistry
    try {
      rawRegistry = await readFile(registryPath, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
    }
    if (rawRegistry !== undefined) {
      try {
        const parsed = JSON.parse(rawRegistry)
        if (parsed?.active && parsed.active !== EMBEDDED_ENGINE_ID) {
          rt.warn?.('ds-bot: migrating memory registry from "%s" to embedded %s', parsed.active, EMBEDDED_ENGINE_ID)
        }
      } catch {
        rt.warn?.('ds-bot: migrating unreadable memory registry to embedded %s', EMBEDDED_ENGINE_ID)
      }
      try {
        await rename(registryPath, `${registryPath}.migrated`)
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
      }
    }
    migrated = true
  }

  const ensureMigrated = () => {
    if (migrated || closed) return Promise.resolve()
    if (migrating) return migrating
    migrating = migrateAndMark().catch((error) => {
      rt.warn?.('ds-bot: embedded memory migration failed: %s', error?.message ?? error)
    }).finally(() => {
      migrating = null
    })
    return migrating
  }

  void ensureMigrated()
  rt.externalMemoryEngineActive.ready = ensureMigrated
  ctx.effect(() => () => {
    closed = true
    const detach = embeddedDetach
    embeddedDetach = null
    try { detach?.() } catch (error) { rt.warn?.('ds-bot: embedded memory dispose failed: %s', error.message) }
  }, 'ds-bot: private memory engine')
}

// A fresh closure per mount prevents a late result from one engine from
// looking up another engine's scope, journal, summaries or active turns.
function mountEngine(rt, candidate) {
  const { ctx, config, home, state } = rt
  const contextRuntime = ensureContextRuntime(rt)
  const safeId = id => (/^[\w-]{1,128}$/.test(id) ? id : createHash('sha256').update(String(id)).digest('hex').slice(0, 32))
  // Preserve the original Mem location across the 0.0.17 upgrade.
  const memRoot = candidate.engineId === 'dk-dsh-mem' ? join(home, 'memory') : join(home, 'memory', 'engines', candidate.engineId)
  const engineDataDir = join(memRoot, 'engine')
  const botEngineDir = botId => join(memRoot, 'bots', safeId(botId), 'engine')
  const groupEngineDir = roomId => join(memRoot, 'groups', safeId(roomId), 'engine')
  const teamEngineDir = () => join(memRoot, 'team', 'engine')

  const roomIdOf = sessionId =>
    rt.groupOwners?.get(sessionId)?.roomId ??
    rt.taskOwners?.get(sessionId)?.roomId ??
    rt.pastOwners?.get(sessionId)?.roomId
  const readableCoordDb = () => (typeof rt.existingCoordDb === 'function'
    ? rt.existingCoordDb()
    : (rt.coordDb && !rt.coordDb.isClosed?.() ? rt.coordDb : null))
  const isExternalSessionId = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    if (rt.externalOwners?.has?.(sessionId) === true || rt.externalPastOwners?.has?.(sessionId) === true) return true
    const ownership = resolveSessionOwnership(rt, sessionId)
    if (ownership.kind === 'external' || ownership.externalRole !== undefined || ownership.threadId !== undefined) return true
    try {
      const work = readableCoordDb()?.getWorkBySessionId?.(sessionId)
      if (work && isExternalWork(rt, work)) return true
    } catch {
      // Fail safe without breaking session lookup when coordDb is unavailable
    }
    return false
  }
  const keeperOf = room => rt.botOf(room?.admin) ?? (room?.members ?? []).map(id => rt.botOf(id)).find(Boolean)
  const writesTeam = botId => rt.isMain?.(botId) === true || Object.values(state.rooms ?? {}).some(room => room.admin === botId)
  const languageNow = () => rt.uiLanguage?.() ?? 'the language most entries are written in'

  const ownScopeDesc = (bot, { readonly = false } = {}) => ({
    scopeKey: `bot:${bot.id}`,
    label: bot.name,
    kind: 'bot',
    toolScope: 'own',
    storageDir: botEngineDir(bot.id),
    readonly,
  })
  const groupScopeDesc = (room, { readonly = false } = {}) => ({
    scopeKey: `group:${room.id}`,
    label: room.name,
    kind: 'group',
    toolScope: 'group',
    storageDir: groupEngineDir(room.id),
    readonly,
  })
  const teamScopeDesc = ({ readonly = true } = {}) => ({
    scopeKey: 'team',
    label: 'Team memory',
    kind: 'team',
    toolScope: 'team',
    storageDir: teamEngineDir(),
    readonly,
  })

  const scopeDescriptorForKey = (scopeKey, { writable = false } = {}) => {
    if (scopeKey === 'team') return teamScopeDesc({ readonly: !writable })
    if (typeof scopeKey === 'string' && scopeKey.startsWith('bot:')) {
      const botId = scopeKey.slice(4)
      const bot = rt.botOf(botId)
      return {
        scopeKey,
        label: bot?.name ?? botId,
        kind: 'bot',
        storageDir: botEngineDir(botId),
        readonly: !writable,
      }
    }
    if (typeof scopeKey === 'string' && scopeKey.startsWith('group:')) {
      const roomId = scopeKey.slice(6)
      const room = rt.roomOf(roomId)
      return {
        scopeKey,
        label: room?.name ?? roomId,
        kind: 'group',
        storageDir: groupEngineDir(roomId),
        readonly: !writable,
      }
    }
    return undefined
  }

  // Monotonic per-scope event ID catalog so `extractMemories` and `runAutoDream`
  // watermarks advance monotonically across part switches (`seq` resetting to 1)
  // and concurrent task threads.
  const historyIdCaches = new Map()
  const loadHistoryIdMap = (scopeKey) => {
    let entry = historyIdCaches.get(scopeKey)
    if (entry) return entry
    const desc = scopeDescriptorForKey(scopeKey)
    const filePath = desc?.storageDir ? join(desc.storageDir, '.history-ids.json') : join(engineDataDir, `${safeId(scopeKey)}.history-ids.json`)
    let data = { nextId: 1, map: {} }
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
      if (parsed && typeof parsed.nextId === 'number' && parsed.map && typeof parsed.map === 'object') {
        data = { nextId: Math.max(1, parsed.nextId), map: { ...parsed.map } }
      }
    } catch {
      // Fresh history ID catalog
    }
    entry = { filePath, data, dirty: false }
    historyIdCaches.set(scopeKey, entry)
    return entry
  }
  const flushHistoryIdMap = (scopeKey) => {
    const entry = historyIdCaches.get(scopeKey)
    if (!entry || !entry.dirty || rt.readOnly?.() !== undefined) return
    const keys = Object.keys(entry.data.map)
    if (keys.length > MAX_PERSISTED_HISTORY_IDS) {
      const trimmed = {}
      for (const k of keys.slice(-MAX_PERSISTED_HISTORY_IDS)) {
        trimmed[k] = entry.data.map[k]
      }
      entry.data.map = trimmed
    }
    try {
      atomicWriteJsonSync(entry.filePath, entry.data)
      entry.dirty = false
    } catch {
      // Best-effort cache persistence
    }
  }
  const assignEventId = (scopeKey, sessionId, seq) => {
    const entry = loadHistoryIdMap(scopeKey)
    const composite = `${sessionId}#${seq}`
    const existing = entry.data.map[composite]
    if (typeof existing === 'number' && Number.isFinite(existing)) {
      return existing
    }
    const id = entry.data.nextId++
    entry.data.map[composite] = id
    entry.dirty = true
    return id
  }
  const peekEventId = (scopeKey, sessionId, seq) => {
    const entry = loadHistoryIdMap(scopeKey)
    const existing = entry.data.map[`${sessionId}#${seq}`]
    return typeof existing === 'number' && Number.isFinite(existing) ? existing : undefined
  }

  const sessionsForScope = (scopeKey) => {
    if (typeof scopeKey !== 'string' || scopeKey === '') return []
    if (scopeKey.startsWith('bot:')) {
      const botId = scopeKey.slice(4)
      const bot = rt.botOf(botId)
      if (!bot) return []
      const list = []
      const seen = new Set()
      const push = (sid) => {
        if (typeof sid === 'string' && sid !== '' && !seen.has(sid) && !isWorkerSession(sid) && !isExternalSessionId(sid)) {
          seen.add(sid)
          list.push(sid)
        }
      }
      for (const seg of bot.segments ?? []) push(seg.sessionId)
      push(rt.chatOf?.(bot.id))
      for (const task of bot.tasks ?? []) {
        if (typeof rt.partsOfTask === 'function') {
          for (const part of rt.partsOfTask(bot.id, task.id) ?? []) push(part.sessionId)
        } else {
          for (const seg of task.inheritedSegments ?? []) push(seg.sessionId)
          for (const seg of task.segments ?? []) push(seg.sessionId)
          push(task.sessionId)
        }
      }
      return list
    }
    if (scopeKey.startsWith('group:')) {
      const roomId = scopeKey.slice(6)
      const room = rt.roomOf(roomId)
      if (!room) return []
      const keeper = keeperOf(room)
      if (keeper && typeof rt.partsOf === 'function') {
        const parts = rt.partsOf(keeper.id, room.id) ?? []
        if (parts.length > 0) {
          return parts
            .map(p => p.sessionId)
            .filter(sid => typeof sid === 'string' && sid !== '' && !isWorkerSession(sid) && !isExternalSessionId(sid))
        }
      }
      const list = []
      const seen = new Set()
      const push = (sid) => {
        if (typeof sid === 'string' && sid !== '' && !seen.has(sid) && !isWorkerSession(sid) && !isExternalSessionId(sid)) {
          seen.add(sid)
          list.push(sid)
        }
      }
      for (const p of room.parts ?? []) push(p.sessionId)
      push(rt.sessionOfRoom?.(room))
      if (keeper && room.sessions?.[keeper.id]) push(room.sessions[keeper.id])
      if (list.length === 0) {
        for (const sid of Object.values(room.sessions ?? {})) push(sid)
      }
      return list
    }
    return []
  }

  const trustOf = (who, source) => {
    if (who !== 'user') return 'bot'
    const rpcId = typeof source?.rpcId === 'string' ? source.rpcId : ''
    return rpcId.startsWith('im:') || rpcId.startsWith('api:') ? 'external' : 'owner'
  }

  // Mirrors memory-review.js cluster tainting: external im:/api: prompts taint the
  // entire turn cluster (including assistant replies and relays) when `trustedOnly`
  // is true, and bounded truncated scans fail closed on open clusters.
  async function readSessionTranscript(sessionId, { trustedOnly = true, signal } = {}) {
    if (!sessionId || typeof rt.eventsBackwards !== 'function') {
      return { turns: [], compactions: [], shadowCutoff: null }
    }
    const readSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(HISTORY_READ_TIMEOUT_MS)])
      : AbortSignal.timeout(HISTORY_READ_TIMEOUT_MS)
    const scan = {}
    const collectedReversed = []
    const compactionsReversed = []
    let shadowCutoff = null
    let answers = []
    let pendingTail = []
    let pendingUsers = []

    const pushItem = (item) => {
      if (trustedOnly && item.trust === 'external') return
      if (!item.text || item.text === HANDOFF_ACK) return
      collectedReversed.push(item)
    }

    const flushCluster = (forceExternal = false) => {
      if (pendingUsers.length === 0) return
      const tainted = forceExternal || pendingUsers.some(item => item.trust === 'external')
      const keep = pendingUsers[0].keepAnswers
      if (pendingTail.length > 0) {
        for (const item of pendingTail) {
          pushItem(tainted ? { ...item, trust: 'external' } : item)
        }
      }
      if (keep && answers.length > 0) {
        for (const item of answers) {
          pushItem(tainted ? { ...item, trust: 'external' } : item)
        }
      }
      for (const item of pendingUsers) {
        if (item.line !== undefined) {
          pushItem(tainted ? { ...item.line, trust: 'external' } : item.line)
        }
      }
      answers = []
      pendingTail = []
      pendingUsers = []
    }

    try {
      for await (const event of rt.eventsBackwards(sessionId, readSignal, HISTORY_SCAN_PAGES, scan)) {
        if (event.type === 'compaction/summary') {
          const endSeq = event.data?.shadowedRange?.end
          if (Number.isInteger(endSeq) && (shadowCutoff === null || endSeq > shadowCutoff)) {
            shadowCutoff = endSeq
          }
          compactionsReversed.push({
            sessionId,
            seq: event.seq,
            shadowedStart: event.data?.shadowedRange?.start ?? null,
            shadowedEnd: endSeq ?? null,
            summary: typeof event.data?.summary === 'string' ? event.data.summary : '',
            createdAt: typeof event.time === 'number' ? event.time : Date.now(),
          })
          continue
        }
        if (
          event.type === 'turn/end' &&
          event.data?.reason?.kind === 'error' &&
          normalizeFailureCode(event.data.reason.error ?? event.data.reason.failure) === INPUT_CONTENT_BLOCKED
        ) {
          return { turns: [], compactions: compactionsReversed.reverse(), shadowCutoff }
        }
        const source = event.data?.source
        if (MEMORY_MESSAGE_KINDS.has(source?.kind)) continue
        const entry = rt.historyEntry?.(event, false)
        if (entry === undefined) continue
        if (entry.answer) {
          if (pendingUsers.length > 0) flushCluster()
          answers.push({
            sessionId,
            seq: event.seq,
            kind: 'assistant',
            role: 'assistant',
            text: entry.text,
            trust: 'bot',
            createdAt: typeof event.time === 'number' ? event.time : Date.now(),
          })
          continue
        }
        const trust = trustOf(entry.who, source)
        if (entry.who === 'user' && entry.keepAnswers) {
          const line =
            entry.text !== ''
              ? {
                  sessionId,
                  seq: event.seq,
                  kind: 'user',
                  role: 'user',
                  text: entry.text,
                  trust,
                  createdAt: typeof event.time === 'number' ? event.time : Date.now(),
                }
              : undefined
          pendingUsers.push({ trust, keepAnswers: true, line })
          continue
        }
        if (pendingUsers.length > 0) flushCluster()
        if (entry.who === 'bot' && entry.keepAnswers) {
          pendingTail.push(...answers)
          answers = []
          if (entry.text !== '') {
            pendingTail.push({
              sessionId,
              seq: event.seq,
              kind: 'user',
              role: 'user',
              text: entry.text,
              trust,
              createdAt: typeof event.time === 'number' ? event.time : Date.now(),
            })
          }
          continue
        }
        if (pendingTail.length > 0) {
          for (const item of pendingTail) pushItem(item)
          pendingTail = []
        }
        const kept = entry.keepAnswers ? answers : []
        answers = []
        for (const item of kept) pushItem(item)
        if (entry.text !== '') {
          pushItem({
            sessionId,
            seq: event.seq,
            kind: entry.who === 'user' ? 'user' : 'assistant',
            role: entry.who === 'user' ? 'user' : 'assistant',
            text: entry.text,
            trust,
            createdAt: typeof event.time === 'number' ? event.time : Date.now(),
          })
        }
      }
      const truncated = scan.capped === true && scan.complete !== true
      if (pendingUsers.length > 0) flushCluster(truncated)
      if (pendingTail.length > 0) {
        for (const item of pendingTail) pushItem(truncated ? { ...item, trust: 'external' } : item)
      }
      if (answers.length > 0 && !truncated) {
        for (const item of answers) pushItem(item)
      }
    } catch {
      // Fail safely if session log is temporarily unreadable
    }

    return {
      turns: collectedReversed.reverse(),
      compactions: compactionsReversed.reverse(),
      shadowCutoff,
    }
  }

  const foregroundChatSessions = (bot) => {
    const list = []
    const seen = new Set()
    const push = (sid) => {
      if (typeof sid === 'string' && sid !== '' && !seen.has(sid) && !isWorkerSession(sid) && !isExternalSessionId(sid)) {
        seen.add(sid)
        list.push(sid)
      }
    }
    for (const seg of bot?.segments ?? []) push(seg?.sessionId)
    push(rt.chatOf?.(bot?.id))
    return list
  }

  const resolveNonChatTaskSource = (botId, sessionId) => {
    if (!botId || !sessionId || isWorkerSession(sessionId) || isExternalSessionId(sessionId)) return undefined
    if (roomIdOf(sessionId) !== undefined) return undefined
    const taskOwner = rt.taskOwners?.get?.(sessionId)
    if (taskOwner?.roomId) return undefined
    try {
      const db = readableCoordDb()
      let work = db?.getWorkBySessionId?.(sessionId)
      if (!work && taskOwner?.taskId) {
        work = db?.getWork?.(`task:${taskOwner.taskId}`) ?? db?.getWork?.(taskOwner.taskId)
      }
      if (work) {
        if (isExternalWork(rt, work)) return undefined
        if (work.roomId) return undefined
        if (taskOwner !== undefined || work.parentWorkId || work.kind === 'task') {
          const root = work.rootWorkId || work.workId
          if (typeof root === 'string' && root !== '') return `work:${root}`
        }
      }
    } catch {
      // Fall back to runtime task ownership metadata if coordDb lookup fails
    }
    if (taskOwner?.taskId) return `task:${botId}:${taskOwner.taskId}`
    const bot = rt.botOf(botId)
    for (const task of bot?.tasks ?? []) {
      if (!task?.id || task.roomId) continue
      const inTask = task.sessionId === sessionId
        || (task.segments ?? []).some(seg => seg?.sessionId === sessionId)
      if (inTask) return `task:${botId}:${task.id}`
    }
    return null
  }

  const annotateScopeTurnSources = (scopeKey, items) => {
    if (typeof scopeKey !== 'string' || !scopeKey.startsWith('bot:')) return
    const botId = scopeKey.slice(4)
    if (!botId) return
    const chatItems = []
    for (const item of items) {
      if (!item || item.trust === 'external') continue
      const direct = resolveNonChatTaskSource(botId, item.sessionId)
      if (direct === undefined) continue
      if (typeof direct === 'string') {
        item.taskSource = direct
        continue
      }
      chatItems.push(item)
    }
    chatItems.sort((a, b) => {
      const at = typeof a.createdAt === 'number' && Number.isFinite(a.createdAt) ? a.createdAt : 0
      const bt = typeof b.createdAt === 'number' && Number.isFinite(b.createdAt) ? b.createdAt : 0
      return (at - bt) || ((a.id ?? 0) - (b.id ?? 0))
    })
    let lastChatTime = null
    let currentChatEpisode = null
    for (const item of chatItems) {
      const ts = typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : null
      if (!currentChatEpisode || (ts !== null && lastChatTime !== null && Math.abs(ts - lastChatTime) > FOREGROUND_EPISODE_GAP_MS)) {
        currentChatEpisode = `ep:${botId}:${item.id}`
      }
      if (ts !== null) lastChatTime = ts
      item.taskSource = currentChatEpisode
    }
  }

  const hasInternalGap = (turns) => {
    let prevTs = null
    for (const item of turns) {
      const ts = typeof item?.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : null
      if (ts === null) continue
      if (prevTs !== null && Math.abs(ts - prevTs) > FOREGROUND_EPISODE_GAP_MS) return true
      prevTs = ts
    }
    return false
  }

  const loadForegroundEpisodeTurns = async (scopeKey, botId, targetSid, { trustedOnly = true, preloadedTargetTurns = null, preloadedEnriched = null } = {}) => {
    const bot = rt.botOf(botId)
    const chatSids = foregroundChatSessions(bot)
    const idx = chatSids.indexOf(targetSid)
    const prefixSids = idx >= 0 ? chatSids.slice(0, idx + 1) : [...chatSids, targetSid]
    const perSessionReversed = []
    let nextEarliestTs = null
    for (let i = prefixSids.length - 1; i >= 0; i -= 1) {
      const sid = prefixSids[i]
      const isTarget = i === prefixSids.length - 1
      const rawTurns = isTarget && preloadedTargetTurns !== null
        ? preloadedTargetTurns
        : (await readSessionTranscript(sid, { trustedOnly })).turns
      perSessionReversed.push({ sid, isTarget, turns: rawTurns })
      const timestamps = rawTurns
        .map(item => (typeof item?.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : null))
        .filter(ts => ts !== null)
      if (timestamps.length > 0) {
        const curLatestTs = Math.max(...timestamps)
        const curEarliestTs = Math.min(...timestamps)
        if (!isTarget && nextEarliestTs !== null && Math.abs(nextEarliestTs - curLatestTs) > FOREGROUND_EPISODE_GAP_MS) {
          break
        }
        if (!isTarget && hasInternalGap(rawTurns)) {
          break
        }
        nextEarliestTs = nextEarliestTs === null ? curEarliestTs : Math.min(nextEarliestTs, curEarliestTs)
      }
    }
    const combined = []
    for (const segment of perSessionReversed.reverse()) {
      if (segment.isTarget && preloadedEnriched !== null) {
        combined.push(...preloadedEnriched)
        continue
      }
      for (const item of segment.turns) {
        combined.push({
          ...item,
          id: assignEventId(scopeKey, item.sessionId, item.seq),
          scopeKey,
          toolName: '',
        })
      }
    }
    annotateScopeTurnSources(scopeKey, combined)
    return combined
  }

  const resolveTaskSource = async ({ sessionId, targetScopeKey } = {}) => {
    if (!sessionId || isWorkerSession(sessionId) || isExternalSessionId(sessionId)) return undefined
    const callerBotId = rt.selfOf?.(sessionId)
    if (!callerBotId || targetScopeKey !== `bot:${callerBotId}`) return undefined
    if (roomIdOf(sessionId) !== undefined) return undefined
    const direct = resolveNonChatTaskSource(callerBotId, sessionId)
    if (direct === undefined) return undefined
    if (typeof direct === 'string') return direct
    const all = await loadForegroundEpisodeTurns(targetScopeKey, callerBotId, sessionId, { trustedOnly: true })
    flushHistoryIdMap(targetScopeKey)
    if (all.length === 0) return `ep:${callerBotId}:${sessionId}`
    const lastUser = [...all].reverse().find(item => item.kind === 'user' && item.taskSource)
    const lastAny = [...all].reverse().find(item => item.taskSource)
    return lastUser?.taskSource ?? lastAny?.taskSource ?? `ep:${callerBotId}:${sessionId}`
  }

  const historyAdapter = {
    async getConversationTurnsSince(scopeKey, sessionId, afterCursor = 0, limit = 40, { trustedOnly = true } = {}) {
      if (isExternalSessionId(sessionId)) return []
      const { turns } = await readSessionTranscript(sessionId, { trustedOnly })
      const enriched = turns.map((item) => ({
        ...item,
        id: assignEventId(scopeKey, item.sessionId, item.seq),
        scopeKey,
        toolName: '',
      }))
      if (typeof scopeKey === 'string' && scopeKey.startsWith('bot:')) {
        const botId = scopeKey.slice(4)
        const direct = resolveNonChatTaskSource(botId, sessionId)
        if (typeof direct === 'string') {
          for (const item of enriched) {
            if (item.trust !== 'external') item.taskSource = direct
          }
        } else if (direct === null) {
          await loadForegroundEpisodeTurns(scopeKey, botId, sessionId, {
            trustedOnly,
            preloadedTargetTurns: turns,
            preloadedEnriched: enriched,
          })
        }
      }
      flushHistoryIdMap(scopeKey)
      return enriched.filter((item) => item.id > Number(afterCursor || 0)).slice(0, Math.max(1, limit))
    },

    async getRecentScopeEvents(scopeKey, { afterEventId = 0, limit = 120, fallbackLimit = 60, trustedOnly = true } = {}) {
      const sids = sessionsForScope(scopeKey)
      const all = []
      for (const sid of sids) {
        const { turns } = await readSessionTranscript(sid, { trustedOnly })
        for (const item of turns) {
          all.push({
            ...item,
            id: assignEventId(scopeKey, item.sessionId, item.seq),
            scopeKey,
            toolName: '',
          })
        }
      }
      annotateScopeTurnSources(scopeKey, all)
      flushHistoryIdMap(scopeKey)
      const safeAfter = Number(afterEventId || 0)
      let matched = all.filter((item) => item.id > safeAfter)
      if (matched.length === 0 && fallbackLimit > 0) {
        matched = all.slice(-Math.max(1, fallbackLimit))
      }
      return matched.slice(-Math.max(1, limit))
    },

    async getCompactionsSince(scopeKey, { afterEventId = 0, limit = 10, sessionId = null } = {}) {
      const sids = sessionId ? [sessionId] : sessionsForScope(scopeKey)
      const safeAfter = Number(afterEventId || 0)
      const results = []
      for (const sid of sids) {
        const { compactions } = await readSessionTranscript(sid, { trustedOnly: false })
        for (const c of compactions) {
          const eventId = assignEventId(scopeKey, c.sessionId, c.seq)
          if (eventId > safeAfter) {
            results.push({ id: eventId, eventId, scopeKey, ...c })
          }
        }
      }
      flushHistoryIdMap(scopeKey)
      return results.slice(-Math.max(1, limit))
    },

    async getActivitySince(scopeKey, afterEventId = 0) {
      const sids = sessionsForScope(scopeKey)
      const safeAfter = Number(afterEventId || 0)
      const touchedSessionIds = new Set()
      let touchedTurns = 0
      let touchedCompactions = 0
      let maxEventId = 0

      for (const sid of sids) {
        const { turns, compactions } = await readSessionTranscript(sid, { trustedOnly: false })
        for (const item of turns) {
          const id = assignEventId(scopeKey, item.sessionId, item.seq)
          if (id > maxEventId) maxEventId = id
          if (id > safeAfter) {
            touchedSessionIds.add(sid)
            if (item.kind === 'user') touchedTurns += 1
          }
        }
        for (const c of compactions) {
          const id = assignEventId(scopeKey, c.sessionId, c.seq)
          if (id > maxEventId) maxEventId = id
          if (id > safeAfter) {
            touchedSessionIds.add(sid)
            touchedCompactions += 1
          }
        }
      }
      flushHistoryIdMap(scopeKey)
      return {
        touchedSessions: touchedSessionIds.size,
        touchedTurns,
        touchedCompactions,
        maxEventId,
      }
    },

    async getSessionMaxEventId(scopeKey, sessionId) {
      const { turns, compactions } = await readSessionTranscript(sessionId, { trustedOnly: false })
      let maxId = 0
      for (const item of turns) {
        const id = assignEventId(scopeKey, item.sessionId, item.seq)
        if (id > maxId) maxId = id
      }
      for (const c of compactions) {
        const id = assignEventId(scopeKey, c.sessionId, c.seq)
        if (id > maxId) maxId = id
      }
      flushHistoryIdMap(scopeKey)
      return maxId
    },

    async getSessionShadowCutoff(sessionId) {
      const { shadowCutoff } = await readSessionTranscript(sessionId, { trustedOnly: false })
      return shadowCutoff
    },

    async getScopeStats(scopeKey) {
      const sids = sessionsForScope(scopeKey)
      let events = 0
      let compactions = 0
      for (const sid of sids) {
        const tr = await readSessionTranscript(sid, { trustedOnly: false })
        events += tr.turns.length
        compactions += tr.compactions.length
      }
      return { sessions: sids.length, events, compactions }
    },

    async searchHistory(
      scopeKey,
      {
        query,
        sessionId = null,
        beforeSeq = null,
        excludeSessionId = null,
        excludeCurrentSessionAfterSeq = null,
        includeTools = false,
        limit = 10,
      } = {},
    ) {
      const cleanQuery = String(query ?? '').trim()
      if (!cleanQuery) return []
      const safeLimit = Math.max(1, Math.min(50, Number(limit) || 10))
      const results = []
      const seen = new Set()

      const passesFilters = (sid, seq) => {
        if (sessionId && sid !== sessionId) return false
        if (excludeSessionId && sid === excludeSessionId && (excludeCurrentSessionAfterSeq == null || seq >= excludeCurrentSessionAfterSeq)) {
          return false
        }
        if (beforeSeq != null && seq >= beforeSeq) return false
        return true
      }

      if (typeof rt.searchOwnChat === 'function' && (scopeKey.startsWith('bot:') || scopeKey.startsWith('group:'))) {
        const isGroup = scopeKey.startsWith('group:')
        const roomId = isGroup ? scopeKey.slice(6) : undefined
        const room = roomId ? rt.roomOf(roomId) : undefined
        const botId = isGroup ? keeperOf(room)?.id : scopeKey.slice(4)
        const parts = botId
          ? (isGroup ? rt.partsOf?.(botId, roomId) : rt.partsOf?.(botId)) ?? []
          : []
        if (botId) {
          try {
            const searched = await rt.searchOwnChat(botId, cleanQuery, {
              askingId: sessionId ?? rt.chatOf?.(botId),
              roomId,
              limit: Math.max(safeLimit * 2, 10),
            })
            for (const line of searched?.lines ?? []) {
              const match = /^\[(?:part\s+(\d+)\s+)?#(\d+)\s+·\s+[^\]]+\]\s*([\s\S]*)$/.exec(line)
              if (!match) continue
              const partNum = match[1] ? Number(match[1]) : 1
              const seq = Number(match[2])
              let body = match[3] ?? ''
              let role = 'user'
              if (body.startsWith('You: ')) {
                role = 'assistant'
                body = body.slice(5)
              } else if (body.startsWith('User: ')) {
                role = 'user'
                body = body.slice(6)
              }
              const part = parts.find(p => p.number === partNum) ?? parts[0]
              const sid = part?.sessionId ?? sessionId ?? sidsFallback(scopeKey)
              if (!sid || !passesFilters(sid, seq)) continue
              const key = `${sid}#${seq}`
              if (seen.has(key)) continue
              seen.add(key)
              results.push({
                id: peekEventId(scopeKey, sid, seq) ?? assignEventId(scopeKey, sid, seq),
                scopeKey,
                sessionId: sid,
                seq,
                kind: role,
                role,
                text: body.slice(0, OWN_CHAT_LINE_MAX * 2),
                toolName: '',
              })
              if (results.length >= safeLimit) break
            }
          } catch {
            // Fall back to direct session transcript scan below
          }
        }
      }

      if (results.length === 0) {
        const needle = cleanQuery.toLowerCase()
        const terms = needle.split(/\s+/).filter(Boolean)
        const targetSids = sessionId ? [sessionId] : sessionsForScope(scopeKey)
        for (const sid of targetSids) {
          const { turns } = await readSessionTranscript(sid, { trustedOnly: false })
          for (let i = turns.length - 1; i >= 0; i--) {
            const item = turns[i]
            if (!includeTools && item.kind === 'tool') continue
            if (!passesFilters(sid, item.seq)) continue
            const lower = item.text.toLowerCase()
            const matched = lower.includes(needle) || (terms.length > 0 && terms.every(t => lower.includes(t)))
            if (!matched) continue
            const key = `${sid}#${item.seq}`
            if (seen.has(key)) continue
            seen.add(key)
            results.push({
              id: assignEventId(scopeKey, sid, item.seq),
              scopeKey,
              sessionId: sid,
              seq: item.seq,
              kind: item.kind,
              role: item.role,
              text: item.text,
              toolName: '',
            })
            if (results.length >= safeLimit) break
          }
          if (results.length >= safeLimit) break
        }
      }

      flushHistoryIdMap(scopeKey)
      return results.slice(0, safeLimit)
    },

    async getEventsAround(scopeKey, sessionId, seq, radius = 3) {
      const { turns } = await readSessionTranscript(sessionId, { trustedOnly: false })
      const idx = turns.findIndex(t => t.seq >= Number(seq))
      const pivot = idx === -1 ? turns.length - 1 : idx
      const start = Math.max(0, pivot - Math.max(0, radius))
      const end = Math.min(turns.length, pivot + Math.max(0, radius) + 1)
      const slice = turns.slice(start, end).map(item => ({
        id: assignEventId(scopeKey, item.sessionId, item.seq),
        scopeKey,
        sessionId: item.sessionId,
        seq: item.seq,
        kind: item.kind,
        role: item.role,
        text: item.text,
        toolName: '',
      }))
      flushHistoryIdMap(scopeKey)
      return slice
    },
  }

  function sidsFallback(scopeKey) {
    return sessionsForScope(scopeKey).at(-1)
  }

  let detach
  let hostHandle = null
  const attachedEngineId = candidate.engineId
  const news = new Map()
  const summaries = new Map()
  const summarizing = new Map()
  const summaryFailures = new Map()
  const summaryEpochs = new Map()
  const activeTurns = new Map()
  const lastPrepared = new Map()
  const residentStateBySession = new Map()
  const trackedScopesBySession = new Map()
  const bridgeGenerationBySession = new Map()
  const inFlightPrepareCount = new Map()
  const disposedPendingCleanup = new Set()
  let nextBridgeGen = 1

  const ensureBridgeGen = (sid) => {
    disposedPendingCleanup.delete(sid)
    let gen = bridgeGenerationBySession.get(sid)
    if (gen === undefined) {
      gen = nextBridgeGen++
      bridgeGenerationBySession.set(sid, gen)
    }
    return gen
  }

  const bumpBridgeSession = (sid, { dispose = false } = {}) => {
    if (!sid) return
    if (dispose && (inFlightPrepareCount.get(sid) ?? 0) === 0) {
      bridgeGenerationBySession.delete(sid)
      disposedPendingCleanup.delete(sid)
      return
    }
    if (dispose) disposedPendingCleanup.add(sid)
    bridgeGenerationBySession.set(sid, nextBridgeGen++)
  }

  const readerSessionsForScope = (scopeKey) => {
    if (typeof scopeKey !== 'string' || scopeKey === '') return []
    const list = []
    const seen = new Set()
    const push = (sid) => {
      if (
        typeof sid === 'string' &&
        sid !== '' &&
        !seen.has(sid) &&
        !isWorkerSession(sid) &&
        !isExternalSessionId(sid)
      ) {
        seen.add(sid)
        list.push(sid)
      }
    }
    if (scopeKey === 'team') {
      for (const botId of Object.keys(state.bots ?? {})) {
        for (const sid of sessionsForScope(`bot:${botId}`)) push(sid)
      }
      for (const roomId of Object.keys(state.rooms ?? {})) {
        for (const sid of sessionsForScope(`group:${roomId}`)) push(sid)
      }
      for (const sid of residentStateBySession.keys()) push(sid)
      for (const sid of lastPrepared.keys()) push(sid)
      for (const sid of activeTurns.keys()) push(sid)
      for (const sid of inFlightPrepareCount.keys()) push(sid)
    } else {
      for (const sid of sessionsForScope(scopeKey)) push(sid)
    }
    for (const [sid, scopeSet] of trackedScopesBySession.entries()) {
      if (scopeSet.has(scopeKey)) push(sid)
    }
    return list
  }

  const invalidateBridgeScopeSessions = (scopeKey, { notifyEngine = false } = {}) => {
    if (typeof scopeKey !== 'string' || scopeKey === '') return
    for (const sid of readerSessionsForScope(scopeKey)) {
      lastPrepared.delete(sid)
      residentStateBySession.delete(sid)
      bumpBridgeSession(sid)
      if (notifyEngine) hostHandle?.invalidateSession?.(sid)
    }
  }
  const dismissedUndo = new Set()
  const pendingDreamPlans = new Map()
  const workspaceTagCache = new Map()

  const pruneDreamPlans = (maxSize = MAX_PENDING_DREAM_PLANS) => {
    while (pendingDreamPlans.size > maxSize) {
      const oldest = pendingDreamPlans.keys().next().value
      if (oldest === undefined) break
      pendingDreamPlans.delete(oldest)
    }
  }

  const resolveWorkspaceTag = ({ sessionId, session, bot, room } = {}) => {
    const rawDir =
      (session ? rt.sessionFolder?.(session) : undefined) ??
      (sessionId ? rt.sessionFolder?.({ id: sessionId }) : undefined) ??
      rt.workDirOf?.({ botId: bot?.id, roomId: room?.id })
    if (typeof rawDir !== 'string' || rawDir.trim() === '') return ''
    const normDir = resolve(rawDir.trim())
    const homeWorkspace = resolve(join(home, 'workspace'))
    if (normDir === homeWorkspace) return ''
    const defaultTeam = rt.defaultTeamFolder?.()
    if (typeof defaultTeam === 'string' && defaultTeam.trim() !== '') {
      const normTeam = resolve(defaultTeam.trim())
      const dshRoot = typeof rt.dshHome === 'string' && rt.dshHome.trim() !== '' ? resolve(rt.dshHome.trim()) : ''
      if (normDir === normTeam && (normDir.startsWith(resolve(home)) || (dshRoot && normDir.startsWith(dshRoot)))) {
        return ''
      }
    }
    if (workspaceTagCache.has(normDir)) {
      const cached = workspaceTagCache.get(normDir)
      if (cached && cached.expiresAt > Date.now()) return cached.tag
      workspaceTagCache.delete(normDir)
    }
    let tag = ''
    let cur = normDir
    for (let depth = 0; depth <= 4; depth += 1) {
      const dotGit = join(cur, '.git')
      try {
        const st = statSync(dotGit)
        if (st.isDirectory()) {
          tag = basename(cur)
          break
        }
        if (st.isFile()) {
          const text = readFileSync(dotGit, 'utf8').slice(0, 512)
          const match = WORKTREE_GITDIR_RE.exec(text)
          if (match) {
            const gitDirAbs = resolve(cur, match[1].trim()).replace(/\\/g, '/')
            const marker = '/.git/worktrees/'
            const idx = gitDirAbs.indexOf(marker)
            tag = idx >= 0 ? basename(gitDirAbs.slice(0, idx)) : basename(cur)
          } else {
            tag = basename(cur)
          }
          break
        }
      } catch {
        // Not a git root at this level
      }
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
    }
    if (!tag) tag = basename(normDir)
    const clean = String(tag).replace(/[\r\n|[\]]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 64)
    if (workspaceTagCache.size >= MAX_WORKSPACE_TAG_CACHE) {
      const oldest = workspaceTagCache.keys().next().value
      if (oldest !== undefined) workspaceTagCache.delete(oldest)
    }
    workspaceTagCache.set(normDir, { tag: clean, expiresAt: Date.now() + WORKSPACE_TAG_CACHE_TTL_MS })
    return clean
  }

  const summaryPath = id => join(memRoot, 'summaries', `${safeId(id)}.json`)
  const panelJournalPath = () => join(memRoot, 'engine-panel-journal.jsonl')

  const invalidateSummary = (id) => {
    summaryEpochs.set(id, (summaryEpochs.get(id) ?? 0) + 1)
    summaries.delete(id)
    summaryFailures.delete(id)
    if (rt.readOnly?.() === undefined) {
      return unlink(summaryPath(id)).catch(() => {})
    }
    return Promise.resolve()
  }

  let journalQueue = Promise.resolve()
  const enqueueJournal = (fn) => {
    const run = journalQueue.then(fn, fn)
    journalQueue = run.then(() => {}, () => {})
    return run
  }

  async function appendPanelJournal(scopeDesc, row) {
    if (rt.readOnly?.() !== undefined) return
    await enqueueJournal(async () => {
      if (rt.readOnly?.() !== undefined) return
      const path = panelJournalPath(scopeDesc)
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      await appendFile(path, JSON.stringify(row) + '\n', { encoding: 'utf8', mode: 0o600 }).catch(() => {})
    })
  }

  async function purgePanelJournalScope(scopeDesc) {
    if (rt.readOnly?.() !== undefined) return
    await enqueueJournal(async () => {
      if (rt.readOnly?.() !== undefined) return
      const path = panelJournalPath(scopeDesc)
      let raw
      try {
        raw = await readFile(path, 'utf8')
      } catch (err) {
        if (err?.code === 'ENOENT') return
        throw err
      }
      const kept = []
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        try {
          const row = JSON.parse(line)
          if (row?.scope === scopeDesc.scopeKey) continue
        } catch {
          // Keep malformed lines untouched
        }
        kept.push(line)
      }
      if (kept.length === 0) {
        await unlink(path).catch((err) => { if (err?.code !== 'ENOENT') throw err })
        return
      }
      const tmpPath = `${path}.tmp-${randomUUID()}`
      try {
        await writeFile(tmpPath, kept.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 })
        await rename(tmpPath, path)
      } catch (err) {
        await unlink(tmpPath).catch(() => {})
        throw err
      }
    })
  }

  function pickBotForCall(scopeKey, sessionId) {
    const direct = sessionId ? rt.botOf(rt.selfOf(sessionId)) : undefined
    if (direct) return direct
    if (typeof scopeKey === 'string' && scopeKey.startsWith('bot:')) {
      const byScope = rt.botOf(scopeKey.slice(4))
      if (byScope) return byScope
    }
    if (typeof scopeKey === 'string' && scopeKey.startsWith('group:')) {
      const room = rt.roomOf(scopeKey.slice(6))
      const keeper = keeperOf(room)
      if (keeper) return keeper
    }
    for (const id of state.mainBotIds ?? []) {
      const b = rt.botOf(id)
      if (b) return b
    }
    return Object.values(state.bots ?? {}).find(Boolean)
  }

  const secretGuard = (text) => (rt.redactSecrets?.(text) ?? text) !== text || looksSecret(text)

  function resolveContext({ sessionId, session } = {}) {
    if (isWorkerSession(sessionId)) return null
    if (isExternalSessionId(sessionId)) return null
    if (!sessionId || !rt.isBotSession?.(sessionId)) return null
    const bot = rt.botOf(rt.selfOf(sessionId))
    if (!bot) return null
    const roomId = roomIdOf(sessionId)
    const room = roomId ? rt.roomOf(roomId) : undefined
    const member = room !== undefined && room.members.includes(bot.id)
    const reviewAllowed = config.memoryReview !== false && state.prefs?.memoryReview !== false
    const autoRecallAllowed = state.prefs?.memoryAutoRecall !== false
    const teamWritable = writesTeam(bot.id)
    const workspace = resolveWorkspaceTag({ sessionId, session, bot, room: member ? room : undefined })

    if (member) {
      const keeper = keeperOf(room)
      const groupScope = groupScopeDesc(room, { readonly: false })
      const readScopes = [
        ownScopeDesc(bot, { readonly: false }),
        groupScope,
        teamScopeDesc({ readonly: !teamWritable }),
      ]
      trackedScopesBySession.set(sessionId, new Set([groupScope.scopeKey, ...readScopes.map(s => s.scopeKey)]))
      return {
        writeScope: groupScope,
        readScopes,
        allowExtract: keeper?.id === bot.id && reviewAllowed,
        allowDream: keeper?.id === bot.id,
        allowAutoRecall: autoRecallAllowed,
        ...(workspace ? { workspace } : {}),
      }
    }

    const own = ownScopeDesc(bot, { readonly: false })
    const readScopes = [own, teamScopeDesc({ readonly: !teamWritable })]
    trackedScopesBySession.set(sessionId, new Set([own.scopeKey, ...readScopes.map(s => s.scopeKey)]))
    return {
      writeScope: own,
      readScopes,
      allowExtract: reviewAllowed,
      allowDream: true,
      allowAutoRecall: autoRecallAllowed,
      ...(workspace ? { workspace } : {}),
    }
  }

  function resolveScopeForTool(args, exec, action) {
    const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id
    if (isWorkerSession(sessionId)) return { error: 'Workers have no memory authorization.' }
    if (isExternalSessionId(sessionId)) return { error: 'External sessions have no team memory authorization.' }
    const botId = rt.selfOf(sessionId)
    const bot = botId ? rt.botOf(botId) : undefined
    if (!bot) return { error: 'Only Bots on the team keep a memory.' }
    const roomId = roomIdOf(sessionId)
    const activeRoom = roomId && rt.roomOf(roomId)?.members.includes(bot.id) ? rt.roomOf(roomId) : undefined
    const raw = unquote(args?.scope ?? args?.scope_id)
    const isReadAction = action === 'list' || action === 'read' || action === 'history'

    if (raw === '') {
      if (isReadAction) {
        const scopes = activeRoom
          ? [ownScopeDesc(bot), groupScopeDesc(activeRoom), teamScopeDesc({ readonly: !writesTeam(bot.id) })]
          : [ownScopeDesc(bot), teamScopeDesc({ readonly: !writesTeam(bot.id) })]
        return { scopes, scope: scopes[0] }
      }
      return { scope: activeRoom ? groupScopeDesc(activeRoom) : ownScopeDesc(bot) }
    }

    if (/^(own|me|mine|self|yours?|自己|我)$/i.test(raw)) {
      return { scope: ownScopeDesc(bot) }
    }
    if (/^(group|this group|群|本群|群聊)$/i.test(raw)) {
      if (!activeRoom) {
        return { error: 'There is no group memory here: scope "group" is for the group chat you speak in, from your conversation there.' }
      }
      return { scope: groupScopeDesc(activeRoom) }
    }
    if (/^(team|团队|共享)$/i.test(raw)) {
      if (!isReadAction && !writesTeam(bot.id)) {
        return { error: 'Only Main Bots and group admins write the team memory. Ask a Main Bot with delegate_work what the team should know.' }
      }
      return { scope: teamScopeDesc({ readonly: !writesTeam(bot.id) }) }
    }

    const targetBot = rt.findBot?.(raw) ?? (raw.startsWith('bot:') ? rt.botOf(raw.slice(4)) : undefined)
    if (!targetBot) {
      return { error: `No Bot named ${raw}. scope is "own", ${activeRoom ? '"group", ' : ''}"team", or a Bot's name.` }
    }
    if (targetBot.id !== bot.id) {
      if (!isReadAction && !rt.isMain?.(bot.id)) {
        return { error: "Only a Main Bot can change another Bot's memory. Use delegate_work or note_bot to tell that Bot instead." }
      }
    }
    return { scope: ownScopeDesc(targetBot, { readonly: !isReadAction && !rt.isMain?.(bot.id) && targetBot.id !== bot.id }) }
  }

  function panelOf(body = {}) {
    if (body.roomId !== undefined && body.roomId !== null) {
      const room = rt.roomOf(String(body.roomId))
      if (!room) throw new Error('Unknown group chat')
      return {
        id: room.id,
        name: room.name,
        group: true,
        keeper: keeperOf(room),
        tag: { sessionId: rt.sessionOfRoom?.(room), kind: 'memory' },
        scopes: { group: groupScopeDesc(room) },
      }
    }
    const bot = rt.botOf(String(body.botId ?? ''))
    if (!bot) throw new Error('Unknown Bot')
    return {
      id: bot.id,
      name: bot.name,
      group: false,
      keeper: bot,
      tag: { sessionId: rt.chatOf?.(bot.id), kind: 'memory', cacheKey: `mem-panel:${bot.id}` },
      scopes: { own: ownScopeDesc(bot), team: teamScopeDesc({ readonly: false }) },
    }
  }

  const panelBody = panel => (panel.group ? { roomId: panel.id } : { botId: panel.id })

  function startSummary(panel, entriesByTag, language, hash) {
    const { keeper } = panel
    if (!keeper) return
    const model = keeper.model
    const epoch = summaryEpochs.get(panel.id) ?? 0
    const job = (async () => {
      if (panel.group && rt.groupVaultUnavailable?.()) return
      const formatLines = list => list.map(m => `- [[${m.file}]] ${m.content.trim()}`)
      const request = panel.group
        ? groupSummaryRequest({ name: panel.name, lines: formatLines(entriesByTag.group ?? []), language })
        : summaryRequest({
            name: panel.name,
            own: formatLines(entriesByTag.own ?? []),
            team: formatLines(entriesByTag.team ?? []),
            language,
          })
      const promptText = panel.group ? rt.projectMemoryForGroup?.(panel.id, request) ?? request : request
      const raw = await rt.botShot(keeper, SUMMARY_SYSTEM, promptText, { ...panel.tag, purpose: 'summary' })
      if ((summaryEpochs.get(panel.id) ?? 0) !== epoch) return
      if (panel.group && rt.groupVaultUnavailable?.()) return
      const text = panel.group ? rt.redactGroupVault?.(panel.tag.sessionId, raw) ?? raw : raw
      const value = { hash, text: String(text ?? '').slice(0, SUMMARY_TEXT_MAX), at: Date.now() }
      summaries.set(panel.id, value)
      summaryFailures.delete(panel.id)
      if (rt.readOnly?.() === undefined) {
        try {
          atomicWriteJsonSync(summaryPath(panel.id), value)
        } catch {
          // Non-fatal cache write failure
        }
      }
    })()
      .catch((error) => {
        if ((summaryEpochs.get(panel.id) ?? 0) !== epoch) return
        summaryFailures.set(panel.id, { hash, model, message: error?.message ?? String(error) })
        rt.warn?.('ds-bot: external memory summary for %s failed: %s', panel.name, error)
      })
      .finally(() => summarizing.delete(panel.id))
    summarizing.set(panel.id, job)
  }

  async function savedSummaryAsync(id) {
    if (summaries.has(id)) return summaries.get(id)
    try {
      const parsed = JSON.parse(await readFile(summaryPath(id), 'utf8'))
      if (typeof parsed?.hash === 'string' && typeof parsed?.text === 'string') {
        summaries.set(id, parsed)
        return parsed
      }
    } catch {
      // No summary saved yet
    }
    return undefined
  }

  const userEntryProblem = (text) => {
    if (text === '') return 'Write the entry to save.'
    if (text.length > MEMORY_LIMITS.entry) {
      return `An entry holds at most ${MEMORY_LIMITS.entry} characters. Keep one fact per entry, or save the details as several entries.`
    }
    if ((rt.redactSecrets?.(text) ?? text) !== text || looksSecret(text)) {
      return 'This looks like a key, token, password, or ID number, which memory never keeps.'
    }
    return undefined
  }

  // The panel edits the user's own words: refuse before touching the engine,
  // and use the same validation as the built-in memory tools.
  const checkedUserEntry = (raw) => {
    const text = cleanEntry(raw)
    const problem = userEntryProblem(text)
    if (problem) throw Object.assign(new Error(problem), { code: 'bot/invalid' })
    return text
  }

  // Rows written by the panel are the durable record of a user's direct edit.
  // Fold each file's latest row so restarts keep `by: "user"` without adding
  // fields to the engine's own Markdown format.
  async function userPanelAttribution(scopes) {
    const result = new Map()
    const allowed = new Set(scopes.map(scope => scope.scopeKey))
    const journals = new Set(scopes.map(panelJournalPath))
    for (const file of journals) {
      let raw
      try {
        raw = await readFile(file, 'utf8')
      } catch {
        continue
      }
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        let row
        try {
          row = JSON.parse(line)
        } catch {
          continue
        }
        if (row?.by !== 'user' || !allowed.has(row.scope) || typeof row.file !== 'string') continue
        const key = `${row.scope}\0${row.file}`
        if (row.op === 'remove' || row.op === 'delete') result.delete(key)
        else if (row.op === 'add' || row.op === 'replace' || row.op === 'pin' || row.op === 'unpin') {
          result.set(key, {
            by: 'user',
            source: 'memory panel',
            ...(typeof row.text === 'string' ? { text: row.text.trim() } : {}),
          })
        }
      }
    }
    return result
  }

  async function resolvePanelFile(scopeDesc, body) {
    const listed = await hostHandle.list(scopeDesc)
    const requestedTopic = typeof body.topic === 'string' ? body.topic.trim() : ''
    const requestedText = typeof body.text === 'string' ? body.text.trim() : ''
    if (requestedTopic) {
      const exactFile = listed.memories.find(m => m.file === requestedTopic || m.file === `${requestedTopic}.md`)
      if (exactFile) return exactFile
    }
    if (requestedText) {
      const exactText = listed.memories.find(m => m.content.trim() === requestedText)
      if (exactText) return exactText
      const partial = listed.memories.find(m => m.content.includes(requestedText) || m.name === requestedText)
      if (partial) return partial
    }
    return undefined
  }

  async function summaryReviewFingerprint(panel) {
    const keeper = panel.keeper
    if (!keeper) return ''
    try {
      const selection = await rt.memoryReviewSelection?.(keeper, 'summary')
      if (selection !== undefined) {
        const route = selection.route
        if (route === undefined) return ''
        return `${route.provider}/${route.model}\u0000${selection.effort ?? ''}`
      }
    } catch {
      // Fall through to the configured preference; a missing model leaves the key stable.
    }
    return `${splitRef(rt.state?.prefs?.memoryReviewModel)?.provider ?? ''}/${splitRef(rt.state?.prefs?.memoryReviewModel)?.model ?? keeper.model ?? ''}\u0000${rt.state?.prefs?.memoryReviewEffort ?? ''}`
  }

  async function memoryView(body) {
    const panel = panelOf(body)
    if (panel.group) await rt.loadSecrets?.()
    const attribution = await userPanelAttribution(Object.values(panel.scopes))
    const project = value => (panel.group ? rt.projectMemoryForGroup?.(panel.id, value) ?? value : value)
    const listedByTag = {}
    const entries = []
    const sizes = {}
    const limits = { ...MEMORY_LIMITS }
    const keys = {}
    const backupsByScope = {}
    let latestTidy = null

    for (const [tag, scopeDesc] of Object.entries(panel.scopes)) {
      const listed = await hostHandle.list(scopeDesc)
      listedByTag[tag] = listed
      sizes[tag] = listed.index.bytes
      limits[tag] = ENGINE_INDEX_LIMIT_BYTES
      keys[tag] = scopeDesc.scopeKey
      backupsByScope[tag] = listed.backups
      if (!latestTidy && Array.isArray(listed.backups) && listed.backups.length > 0) {
        const latestBackup = listed.backups[0]
        if (!dismissedUndo.has(latestBackup.backupId)) {
          latestTidy = {
            scope: tag,
            batch: latestBackup.backupId,
            merged: 0,
            moved: 0,
            retired: 0,
            items: [
              {
                text: listed.meta?.lastDreamSummary
                  ? project(listed.meta.lastDreamSummary)
                  : `Dream snapshot ${latestBackup.backupId}`,
              },
            ],
          }
        }
      }
      for (const m of listed.memories) {
        const candidate = attribution.get(`${scopeDesc.scopeKey}\0${m.file}`)
        // A later Bot edit replaces the content; only the exact text the user
        // wrote or approved still carries the user attribution.
        const authored = candidate && (candidate.text === undefined || candidate.text === m.content.trim()) ? candidate : undefined
        entries.push({
          scope: tag,
          topic: m.file,
          file: m.file,
          name: m.name,
          memoryType: m.type,
          workspace: m.workspace ? project(m.workspace) : '',
          description: project(m.description),
          text: project(m.content.trim()),
          id: `${tag}:${m.file}`,
          added: m.modified ? m.modified.slice(0, 10) : null,
          by: authored?.by ?? 'engine',
          source: authored?.source ?? m.type,
          until: null,
          pinned: Boolean(m.pinned),
          expired: false,
          stale: Boolean(m.stale),
          ageDays: m.ageDays ?? 0,
        })
      }
    }

    const activeCount = entries.length
    const language = languageNow()
    const review = await summaryReviewFingerprint(panel)
    const entriesByTag = Object.fromEntries(
      Object.entries(listedByTag).map(([tag, listed]) => [tag, listed.memories]),
    )
    const hash = createHash('sha256')
      .update(JSON.stringify([language, review, entries.map(e => [e.scope, e.file, e.text])]))
      .digest('hex')
    const saved = await savedSummaryAsync(panel.id)
    const prior = summaryFailures.get(panel.id)
    const failed = prior?.hash === hash && prior.model === panel.keeper?.model ? prior : undefined
    const wanted = body.regenerate === true || (body.summarize === true && saved?.hash !== hash && failed === undefined)
    if (wanted && activeCount > 0 && panel.keeper !== undefined && !summarizing.has(panel.id)) {
      startSummary(panel, entriesByTag, language, hash)
    }

    const legacyScopes = []
    let legacyPendingTotal = 0
    for (const [tag, scopeDesc] of Object.entries(panel.scopes)) {
      const legacyDir = scopeDesc.storageDir ? dirname(scopeDesc.storageDir) : null
      if (!legacyDir) continue
      const { pendingCount, skippedExisting, skippedSecret } = inspectLegacyScope(legacyDir, listedByTag[tag]?.memories ?? [], { secretGuard })
      if (pendingCount > 0) {
        legacyPendingTotal += pendingCount
        legacyScopes.push({
          scope: tag,
          scopeKey: scopeDesc.scopeKey,
          pendingCount,
          skippedExisting,
          skippedSecret,
        })
      }
    }

    return {
      ...panelBody(panel),
      engineId: attachedEngineId,
      entries,
      sizes,
      limits,
      summary:
        activeCount > 0 && saved !== undefined
          ? {
              text: panel.group ? rt.redactGroupVault?.(panel.tag.sessionId, saved.text) ?? saved.text : saved.text,
              at: saved.at,
            }
          : null,
      fresh: activeCount === 0 || saved?.hash === hash,
      summarizing: summarizing.has(panel.id),
      tidy: latestTidy,
      keys,
      backups: backupsByScope,
      legacy: legacyPendingTotal > 0 ? { pendingCount: legacyPendingTotal, scopes: legacyScopes } : null,
      places: [
        ...Object.values(state.bots ?? {}).map(bot => ({ key: `bot:${bot.id}`, kind: 'bot', name: bot.name })),
        ...Object.values(state.rooms ?? {}).map(room => ({ key: `group:${room.id}`, kind: 'group', name: room.name })),
      ],
      error: failed !== undefined && !summarizing.has(panel.id) ? project(failed.message) : null,
    }
  }

  async function memoryAdd(body) {
    const panel = panelOf(body)
    const scopeDesc = panel.scopes[body.scope] ?? panel.scopes[panel.group ? 'group' : 'own']
    if (panel.group && rt.groupVaultUnavailable?.()) {
      throw Object.assign(new Error('Unlock the vault before changing group memory.'), { code: 'memory/refused' })
    }
    const text = checkedUserEntry(body.text ?? '')
    const type = MEMORY_TYPES.includes(body.type) ? body.type : 'project'
    const name = String(body.name ?? '').trim() || text.split(/\r?\n/)[0].slice(0, 48)
    const description = String(body.description ?? '').trim() || text.replace(/\s+/g, ' ').slice(0, 110)
    const file = body.file
      ? String(body.file).trim()
      : body.topic
        ? slugFileFromTopic(body.topic, type)
        : undefined
    const written = await hostHandle.write(
      scopeDesc,
      {
        file,
        name,
        type,
        description,
        content: text,
        ...(typeof body.workspace === 'string' ? { workspace: body.workspace } : {}),
        ...(body.pin === true || body.pinned === true ? { pinned: true } : {}),
      },
      { source: 'memory panel' },
    )
    await appendPanelJournal(scopeDesc, {
      id: randomUUID(),
      time: new Date().toISOString(),
      op: 'add',
      scope: scopeDesc.scopeKey,
      file: written.file,
      text: written.content,
      by: 'user',
    })
    return memoryView(panelBody(panel))
  }

  async function memoryEdit(body) {
    const panel = panelOf(body)
    const scopeDesc = panel.scopes[body.scope] ?? panel.scopes[panel.group ? 'group' : 'own']
    if (panel.group && rt.groupVaultUnavailable?.()) {
      throw Object.assign(new Error('Unlock the vault before changing group memory.'), { code: 'memory/refused' })
    }
    const nextText = checkedUserEntry(body.next ?? '')
    const existing = await resolvePanelFile(scopeDesc, body)
    if (!existing) throw new Error('This entry changed or moved. Reload the memory and try again.')
    const updated = await hostHandle.write(
      scopeDesc,
      {
        file: existing.file,
        name: existing.name,
        type: existing.type,
        description: nextText.replace(/\s+/g, ' ').slice(0, 110),
        content: nextText,
        pinned: existing.pinned,
      },
      { source: 'memory panel' },
    )
    await appendPanelJournal(scopeDesc, {
      id: randomUUID(),
      time: new Date().toISOString(),
      op: 'replace',
      scope: scopeDesc.scopeKey,
      file: updated.file,
      before: existing.content,
      text: updated.content,
      by: 'user',
    })
    return memoryView(panelBody(panel))
  }

  async function memoryForget(body) {
    const panel = panelOf(body)
    const scopeDesc = panel.scopes[body.scope] ?? panel.scopes[panel.group ? 'group' : 'own']
    const existing = await resolvePanelFile(scopeDesc, body)
    if (!existing) throw new Error('This entry changed or moved. Reload the memory and try again.')
    await hostHandle.delete(scopeDesc, existing.file, { archive: true, source: 'memory panel' })
    await appendPanelJournal(scopeDesc, {
      id: randomUUID(),
      time: new Date().toISOString(),
      op: 'remove',
      scope: scopeDesc.scopeKey,
      file: existing.file,
      meta: {
        name: existing.name,
        type: existing.type,
        description: existing.description,
        pinned: existing.pinned,
        ...(existing.workspace ? { workspace: existing.workspace } : {}),
        ...(Array.isArray(existing.sources) && existing.sources.length > 0 ? { sources: existing.sources } : {}),
      },
      text: existing.content,
      by: 'user',
    })
    return memoryView(panelBody(panel))
  }

  async function memoryClear(body) {
    if (rt.readOnly?.() !== undefined) {
      throw Object.assign(new Error(rt.readOnly()), { code: 'bot/read-only' })
    }
    const panel = panelOf(body)
    let tag
    if (panel.group) {
      if (body.scope !== undefined && body.scope !== 'group') throw new Error('Unknown memory')
      tag = 'group'
    } else {
      if (body.scope !== 'own' && body.scope !== 'team') throw new Error('Unknown memory')
      tag = body.scope
    }
    if (panel.group && rt.groupVaultUnavailable?.()) {
      throw Object.assign(new Error('Unlock the vault before changing group memory.'), { code: 'memory/refused' })
    }
    const scopeDesc = panel.scopes[tag]
    if (!scopeDesc) throw new Error('Unknown memory')
    let res
    if (typeof hostHandle.clearScope === 'function') {
      res = await hostHandle.clearScope(scopeDesc, { source: 'memory panel' })
    } else {
      const listed = await hostHandle.list(scopeDesc)
      for (const m of listed.memories ?? []) {
        await hostHandle.delete(scopeDesc, m.file, { archive: false, source: 'memory panel' })
      }
      res = clearScopeMemory(engineDataDir, scopeDesc.scopeKey, { storageDir: scopeDesc.storageDir })
    }
    invalidateBridgeScopeSessions(scopeDesc.scopeKey, { notifyEngine: true })
    await purgePanelJournalScope(scopeDesc)
    if (tag === 'team') {
      const ids = new Set(Object.keys(state.bots ?? {}))
      for (const key of summaries.keys()) {
        if (!rt.roomOf?.(key)) ids.add(key)
      }
      await Promise.all([...ids].map(id => invalidateSummary(id)))
      news.delete(panel.id)
    } else {
      await invalidateSummary(panel.id)
      news.delete(panel.id)
    }
    return {
      cleared: res?.cleared ?? 0,
      scope: tag,
      view: await memoryView(panelBody(panel)),
    }
  }

  async function memoryPin(body) {
    const panel = panelOf(body)
    const scopeDesc = panel.scopes[body.scope] ?? panel.scopes[panel.group ? 'group' : 'own']
    const existing = await resolvePanelFile(scopeDesc, body)
    if (!existing) throw new Error('This entry changed or moved. Reload the memory and try again.')
    await hostHandle.setPinned(scopeDesc, existing.file, body.pin === true)
    return memoryView(panelBody(panel))
  }

  async function memoryTidyUndo(body) {
    const panel = panelOf(body)
    const scopeDesc = panel.scopes[body.scope] ?? panel.scopes[panel.group ? 'group' : 'own']
    if (!scopeDesc) throw new Error('Unknown memory')
    const batch = body.batch ? String(body.batch) : null
    const res = await hostHandle.rollback(scopeDesc, batch)
    if (res?.backupId) dismissedUndo.add(res.backupId)
    return memoryView(panelBody(panel))
  }

  async function memoryDream(body) {
    if (rt.readOnly?.() !== undefined) {
      throw Object.assign(new Error(rt.readOnly()), { code: 'bot/read-only' })
    }
    const panel = panelOf(body)
    const scopeTag = body.scope && panel.scopes[body.scope] ? body.scope : (panel.group ? 'group' : 'own')
    const scopeDesc = panel.scopes[scopeTag]
    if (!scopeDesc) throw new Error('Unknown memory')
    if (panel.group) {
      await rt.loadSecrets?.()
      if (rt.groupVaultUnavailable?.()) {
        throw Object.assign(new Error('Unlock the vault before changing group memory.'), { code: 'memory/refused' })
      }
    }
    const project = value => (panel.group ? rt.projectMemoryForGroup?.(panel.id, value) ?? value : value)

    if (body.dryRun === true) {
      const res = await hostHandle.dream(scopeDesc, { skipGates: true, allowMassDelete: false, dryRun: true })
      const rawItems = res?.plan?.items ?? []
      let planId = null
      if (rawItems.length > 0 && res?.plan) {
        pruneDreamPlans(MAX_PENDING_DREAM_PLANS - 1)
        planId = randomUUID()
        pendingDreamPlans.set(planId, {
          scopeKey: scopeDesc.scopeKey,
          plan: res.plan,
          createdAt: Date.now(),
        })
      }
      return {
        dryRun: true,
        ran: false,
        scope: scopeTag,
        planId,
        summary: project(res?.summary ?? ''),
        massDeleteWarning: Boolean(res?.massDeleteWarning),
        plannedDeletes: res?.plannedDeletes ?? 0,
        existingCount: res?.existingCount ?? 0,
        items: rawItems.map((item, index) => ({
          index,
          kind: item.kind,
          file: item.file,
          name: project(item.name ?? item.file),
          type: item.type,
          workspace: item.workspace ? project(item.workspace) : '',
          description: project(item.description ?? ''),
          content: project(item.content ?? ''),
          beforeContent: project(item.beforeContent ?? ''),
          exactDuplicate: Boolean(item.exactDuplicate),
        })),
        view: await memoryView(panelBody(panel)),
      }
    }

    if (typeof body.planId === 'string' && body.planId !== '') {
      const saved = pendingDreamPlans.get(body.planId)
      if (!saved || saved.scopeKey !== scopeDesc.scopeKey) {
        throw Object.assign(new Error('This preview is no longer available. Run consolidation again.'), { code: 'bot/invalid' })
      }
      let operations = saved.plan.operations
      let deselectedFiles = []
      if (Array.isArray(body.selectedIndices)) {
        const picked = new Set(body.selectedIndices.filter(Number.isInteger))
        operations = saved.plan.operations.filter((_, idx) => picked.has(idx))
        deselectedFiles = saved.plan.operations
          .filter((_, idx) => !picked.has(idx))
          .map(op => op?.file)
          .filter(Boolean)
      }
      const res = await hostHandle.dream(scopeDesc, {
        skipGates: true,
        allowMassDelete: body.allowMassDelete === true,
        plan: { ...saved.plan, operations, deselectedFiles },
      })
      if (res?.ran) {
        pendingDreamPlans.delete(body.planId)
        if ((res.updated ?? 0) + (res.deleted ?? 0) > 0) {
          await invalidateSummary(panel.id)
        }
      }
      if (res?.backupId) dismissedUndo.delete(res.backupId)
      return {
        ...res,
        view: await memoryView(panelBody(panel)),
      }
    }

    const res = await hostHandle.dream(scopeDesc, {
      force: body.force !== false,
      ...(body.skipGates !== undefined ? { skipGates: Boolean(body.skipGates) } : {}),
      ...(body.allowMassDelete !== undefined ? { allowMassDelete: Boolean(body.allowMassDelete) } : {}),
    })
    if (res?.backupId) dismissedUndo.delete(res.backupId)
    return {
      ...res,
      view: await memoryView(panelBody(panel)),
    }
  }

  async function memoryAsk(body) {
    const panel = panelOf(body)
    if (!panel.keeper) throw new Error('No Bot is left in this group chat')
    const text = String(body.text ?? '').trim().slice(0, ASK_TEXT_MAX)
    if (text === '') throw new Error('Type a question or a change first')
    if (panel.group) await rt.loadSecrets?.()
    if (panel.group && rt.groupVaultUnavailable?.()) {
      throw Object.assign(new Error('Unlock the vault before asking about group memory.'), { code: 'memory/refused' })
    }
    const numbered = []
    for (const [tag, scopeDesc] of Object.entries(panel.scopes)) {
      const listed = await hostHandle.list(scopeDesc)
      for (const m of listed.memories) {
        numbered.push({ scope: tag, file: { topic: m.file }, memory: m, text: m.content.trim() })
      }
    }
    const request = askRequest({ name: panel.name, group: panel.group, numbered, left: 0, language: languageNow(), text })
    const rawPrompt = panel.group ? rt.projectMemoryForGroup?.(panel.id, request) ?? request : request
    const answer = parseAsk(await rt.botShot(panel.keeper, askSystem(panel.group), rawPrompt, { ...panel.tag, purpose: 'ask' }))
    const homeTag = panel.group ? 'group' : 'own'
    const changes = []
    for (const change of answer.changes.slice(0, ASK_CHANGES_MAX)) {
      const op = String(change?.op ?? '')
      const target = numbered[Number(change?.entry) - 1]
      const tag = op === 'add' ? (change.team === true && panel.scopes.team ? 'team' : homeTag) : target?.scope ?? homeTag
      const scopeDesc = panel.scopes[tag]
      const next = String(change?.text ?? '').trim()
      try {
        if (op !== 'add' && !target) throw new Error(`There is no entry ${change?.entry}.`)
        if (op === 'add') {
          await hostHandle.write(
            scopeDesc,
            {
              name: next.split(/\r?\n/)[0].slice(0, 48),
              type: 'project',
              description: next.replace(/\s+/g, ' ').slice(0, 110),
              content: next,
            },
            { source: 'memory panel' },
          )
        } else if (op === 'edit') {
          await hostHandle.write(
            scopeDesc,
            {
              file: target.memory.file,
              name: target.memory.name,
              type: target.memory.type,
              description: next.replace(/\s+/g, ' ').slice(0, 110),
              content: next,
              pinned: target.memory.pinned,
            },
            { source: 'memory panel' },
          )
        } else if (op === 'remove') {
          await hostHandle.delete(scopeDesc, target.memory.file, { archive: true, source: 'memory panel' })
        }
        changes.push({ op, scope: tag, text: next || target.text, ok: true })
      } catch (error) {
        changes.push({ op, scope: tag, text: next || target?.text || '', ok: false, error: error?.message ?? String(error) })
      }
    }
    return {
      reply: panel.group ? rt.redactGroupVault?.(panel.tag.sessionId, answer.reply) ?? answer.reply : answer.reply,
      changes,
      view: await memoryView(panelBody(panel)),
    }
  }

  async function memoryMove(body) {
    const panel = panelOf(body)
    const fromDesc = panel.scopes[body.scope] ?? panel.scopes[panel.group ? 'group' : 'own']
    const toDesc = scopeDescriptorForKey(String(body.to ?? ''), { writable: true })
    if (!fromDesc || !toDesc) throw new Error('Choose where to move the entry')
    if (toDesc.scopeKey !== fromDesc.scopeKey) {
      const existing = await resolvePanelFile(fromDesc, body)
      if (!existing) throw new Error('This entry changed or moved. Reload the memory and try again.')
      await hostHandle.write(
        toDesc,
        {
          file: existing.file,
          name: existing.name,
          type: existing.type,
          description: existing.description,
          content: existing.content,
          pinned: existing.pinned,
          workspace: existing.workspace || '',
          sources: [],
          replaceSources: true,
        },
        { source: 'memory panel' },
      )
      await hostHandle.delete(fromDesc, existing.file, { archive: true, source: 'memory panel' })
    }
    return memoryView(panelBody(panel))
  }

  async function memoryLayer(body) {
    const panel = panelOf(body)
    return memoryView(panelBody(panel))
  }

  async function memoryHistory(body) {
    const panel = panelOf(body)
    const allowedScopes = new Set(Object.values(panel.scopes).map(s => s.scopeKey))
    const files = new Set(Object.values(panel.scopes).map(panelJournalPath))
    const allRows = []
    for (const file of files) {
      try {
        const raw = await readFile(file, 'utf8')
        for (const line of raw.split('\n')) {
          if (!line.trim()) continue
          try {
            const row = JSON.parse(line)
            if (allowedScopes.has(row.scope)) {
              const tag = Object.entries(panel.scopes).find(([, desc]) => desc.scopeKey === row.scope)?.[0] ?? 'own'
              allRows.push({
                id: row.id,
                op: row.op,
                scope: tag,
                text: row.text ?? '',
                time: row.time,
                by: row.by ?? 'user',
                restored: Boolean(row.restored),
                _raw: row,
              })
            }
          } catch {
            // Skip malformed line
          }
        }
      } catch {
        // No journal yet
      }
    }
    allRows.reverse()
    const before = body.before ? String(body.before) : null
    const startIdx = before ? Math.max(0, allRows.findIndex(r => r.id === before) + 1) : 0
    const slice = allRows.slice(startIdx, startIdx + HISTORY_PAGE_SIZE)
    const more = startIdx + HISTORY_PAGE_SIZE < allRows.length ? slice.at(-1)?.id ?? null : null
    return {
      rows: slice.map(({ _raw, ...rest }) => rest),
      more,
    }
  }

  async function memoryRestore(body) {
    const panel = panelOf(body)
    const targetId = String(body.id ?? '')
    const files = new Set(Object.values(panel.scopes).map(panelJournalPath))
    for (const file of files) {
      let raw
      try {
        raw = await readFile(file, 'utf8')
      } catch {
        continue
      }
      const lines = raw.split('\n').filter(Boolean)
      for (const line of lines) {
        let row
        try {
          row = JSON.parse(line)
        } catch {
          continue
        }
        if (row.id !== targetId) continue
        const scopeDesc = Object.values(panel.scopes).find(s => s.scopeKey === row.scope)
        if (!scopeDesc) throw new Error('Unknown memory')
        if (row.op === 'add') {
          await hostHandle.delete(scopeDesc, row.file, { archive: true, source: 'restore' })
        } else if (row.op === 'remove') {
          await hostHandle.write(
            scopeDesc,
            {
              file: row.file,
              name: row.meta?.name ?? row.file,
              type: row.meta?.type ?? 'project',
              description: row.meta?.description ?? row.text.slice(0, 110),
              content: row.text,
              pinned: Boolean(row.meta?.pinned),
              ...(row.meta?.workspace ? { workspace: row.meta.workspace } : {}),
              sources: Array.isArray(row.meta?.sources) ? row.meta.sources : [],
              replaceSources: true,
            },
            { source: 'restore' },
          )
        } else if (row.op === 'replace' && typeof row.before === 'string') {
          const current = hostHandle.read(scopeDesc, row.file)
          if (current) {
            await hostHandle.write(
              scopeDesc,
              {
                file: current.file,
                name: current.name,
                type: current.type,
                description: row.before.replace(/\s+/g, ' ').slice(0, 110),
                content: row.before,
                pinned: current.pinned,
                ...(current.workspace ? { workspace: current.workspace } : {}),
              },
              { source: 'restore' },
            )
          }
        }
        return memoryView(panelBody(panel))
      }
    }
    throw new Error('This entry change could not be found.')
  }

  function formatImportScopeResult(scope, { scopeKey, imported, skipped, skippedSecret, files }) {
    return { scope, scopeKey, imported, skipped, skippedSecret, files }
  }

  async function memoryImportLegacy(body) {
    const panel = panelOf(body)
    const targets =
      body.scope && panel.scopes[body.scope]
        ? [[body.scope, panel.scopes[body.scope]]]
        : Object.entries(panel.scopes).filter(([, desc]) => !desc.readonly)
    let imported = 0
    let skipped = 0
    let skippedSecret = 0
    const results = []
    for (const [tag, scopeDesc] of targets) {
      if (scopeDesc.readonly) continue
      const legacyDir = scopeDesc.storageDir ? dirname(scopeDesc.storageDir) : null
      if (!legacyDir) continue
      const res = await importLegacyScope({
        dir: legacyDir,
        scopeDesc,
        hostHandle,
        secretGuard,
      })
      for (const item of res.items) {
        await appendPanelJournal(scopeDesc, {
          id: randomUUID(),
          time: new Date().toISOString(),
          op: 'add',
          scope: scopeDesc.scopeKey,
          file: item.file,
          meta: { name: item.name, type: item.type, description: item.description, pinned: item.pinned },
          text: item.text,
          by: 'user',
        })
      }
      imported += res.imported
      skipped += res.skipped
      skippedSecret += res.skippedSecret
      results.push(formatImportScopeResult(tag, res))
    }
    return {
      imported,
      skipped,
      skippedSecret,
      results,
      view: await memoryView(panelBody(panel)),
    }
  }

  async function memoryEndpoint(endpoint, body = {}) {
    switch (endpoint) {
      case 'memory-view': return memoryView(body)
      case 'memory-ask': return memoryAsk(body)
      case 'memory-forget': return memoryForget(body)
      case 'memory-clear': return memoryClear(body)
      case 'memory-pin': return memoryPin(body)
      case 'memory-tidy-undo': return memoryTidyUndo(body)
      case 'memory-dream': return memoryDream(body)
      case 'memory-import-legacy': return memoryImportLegacy(body)
      case 'memory-layer': return memoryLayer(body)
      case 'memory-move': return memoryMove(body)
      case 'memory-history': return memoryHistory(body)
      case 'memory-restore': return memoryRestore(body)
      default: throw new Error(`Unknown endpoint ${endpoint}`)
    }
  }

  async function learningMemoryLines(botId, budget = 3_000) {
    if (budget <= 0 || rt.botOf(botId) === undefined || !hostHandle) return []
    const bot = rt.botOf(botId)
    const [ownListed, teamListed] = await Promise.all([
      hostHandle.list(ownScopeDesc(bot)),
      hostHandle.list(teamScopeDesc()),
    ])
    const toLines = listed => (listed.memories ?? [])
      .filter(m => !secretGuard(`${m.file}\n${m.workspace ?? ''}\n${m.name}\n${m.description}\n${m.content}`))
      .map(m => `${m.name}: ${m.content.trim()}`)
    const ownEntries = toLines(ownListed)
    const teamEntries = toLines(teamListed)
    const takeUpTo = (entries, limit, startCount) => {
      const taken = []
      let used = 0
      for (const text of entries) {
        const cost = text.length + (startCount + taken.length === 0 ? 2 : 3)
        if (used + cost > limit) break
        taken.push(text)
        used += cost
      }
      return { taken, used, rest: entries.slice(taken.length) }
    }
    const teamReserve = ownEntries.length > 0 && teamEntries.length > 0 ? Math.floor(budget / 3) : 0
    const ownFirst = takeUpTo(ownEntries, budget - teamReserve, 0)
    const teamFirst = takeUpTo(teamEntries, budget - ownFirst.used, ownFirst.taken.length)
    const remaining = budget - ownFirst.used - teamFirst.used
    const ownExtra = remaining > 0 ? takeUpTo(ownFirst.rest, remaining, ownFirst.taken.length + teamFirst.taken.length) : { taken: [] }
    return [...ownFirst.taken, ...ownExtra.taken, ...teamFirst.taken]
  }

  async function learningMemoryRecords(botId) {
    if (!hostHandle || !botId) return []
    const bot = rt.botOf(botId)
    if (!bot || bot.externalAccess === true) return []
    const listed = await hostHandle.list(ownScopeDesc(bot))
    return (listed.memories ?? [])
      .filter(m => !secretGuard(`${m.file}\n${m.workspace ?? ''}\n${m.name}\n${m.description}\n${m.content}`))
      .map(m => ({
        file: m.file,
        name: m.name,
        type: m.type,
        description: m.description,
        content: m.content,
        sources: Array.isArray(m.sources) ? [...m.sources] : [],
        workspace: m.workspace || '',
        pinned: Boolean(m.pinned),
        modifiedMs: m.modifiedMs,
      }))
  }

  async function learningCrossBotSnapshot() {
    if (!hostHandle) return { bots: [], teamMemories: [] }
    const eligible = Object.values(state.bots ?? {}).filter(b =>
      b && typeof b.id === 'string' && b.externalAccess !== true && !isWorkerSession(b.id) && rt.deletingBots?.has?.(b.id) !== true)
    const [teamListed, botEntries] = await Promise.all([
      hostHandle.list(teamScopeDesc()),
      Promise.all(eligible.map(async (bot) => {
        const listed = await hostHandle.list(ownScopeDesc(bot))
        const memories = (listed.memories ?? [])
          .filter(m =>
            (m.type === 'user' || m.type === 'feedback')
            && !m.workspace
            && Array.isArray(m.sources) && m.sources.length >= 1
            && !secretGuard(`${m.file}\n${m.workspace ?? ''}\n${m.name}\n${m.description}\n${m.content}`))
          .map(m => ({
            file: m.file,
            name: m.name,
            type: m.type,
            description: m.description,
            content: m.content,
            sources: [...m.sources],
            pinned: Boolean(m.pinned),
            modifiedMs: m.modifiedMs,
          }))
        return { botId: bot.id, name: bot.name || bot.id, memories }
      })),
    ])
    const teamMemories = (teamListed.memories ?? []).map((m) => {
      const isProtected = secretGuard(`${m.file}\n${m.workspace ?? ''}\n${m.name}\n${m.description}\n${m.content}`)
      return isProtected
        ? {
            file: m.file,
            name: '',
            type: m.type,
            description: '',
            content: '',
            pinned: Boolean(m.pinned),
            holdsSecret: true,
            modifiedMs: m.modifiedMs,
          }
        : {
            file: m.file,
            name: m.name,
            type: m.type,
            description: m.description,
            content: m.content,
            pinned: Boolean(m.pinned),
            holdsSecret: false,
            modifiedMs: m.modifiedMs,
          }
    })
    return { bots: botEntries, teamMemories }
  }

  function inspectLiveSkillEvidence(botId, evidenceFiles) {
    if (!hostHandle || typeof botId !== 'string' || botId === '' || !Array.isArray(evidenceFiles) || evidenceFiles.length === 0 || isWorkerSession(botId) || rt.deletingBots?.has?.(botId) === true) {
      return { ok: false, files: [], sourceCount: 0 }
    }
    const liveBot = rt.botOf?.(botId)
    if (!liveBot || liveBot.externalAccess === true) {
      return { ok: false, files: [], sourceCount: 0 }
    }
    const seen = new Set()
    const safeFiles = []
    const sources = new Set()
    for (const rawFile of evidenceFiles) {
      const refFile = typeof rawFile === 'string' ? rawFile.trim() : ''
      if (!refFile || seen.has(refFile)) continue
      seen.add(refFile)
      if (secretGuard(refFile)) continue
      let liveMem = null
      try {
        liveMem = hostHandle.read(ownScopeDesc(liveBot), refFile)
      } catch {
        liveMem = null
      }
      if (!liveMem || !Array.isArray(liveMem.sources) || liveMem.sources.length < 1) continue
      if (secretGuard(`${liveMem.file}\n${liveMem.workspace ?? ''}\n${liveMem.name}\n${liveMem.description}\n${liveMem.content}`)) continue
      safeFiles.push(liveMem.file)
      for (const src of liveMem.sources) {
        if (typeof src === 'string' && src.trim() !== '') sources.add(src.trim())
      }
    }
    return safeFiles.length >= 1 && sources.size >= 2
      ? { ok: true, files: safeFiles, sourceCount: sources.size }
      : { ok: false, files: [], sourceCount: 0 }
  }

  function inspectLiveTeamEvidence(evidenceRefs) {
    if (!hostHandle || !Array.isArray(evidenceRefs) || evidenceRefs.length === 0) {
      return { ok: false, bots: [], rootSourceCount: 0, refs: [] }
    }
    const matchedEntries = []
    const seenBotIds = new Set()
    for (const ref of evidenceRefs) {
      const bid = typeof ref?.botId === 'string' ? ref.botId : ''
      const refFile = typeof ref?.file === 'string' ? ref.file : ''
      const refType = typeof ref?.type === 'string' ? ref.type : ''
      const refDigest = typeof ref?.digest === 'string' ? ref.digest : ''
      if (!bid || !refFile || !refDigest || seenBotIds.has(bid) || isWorkerSession(bid) || rt.deletingBots?.has?.(bid) === true) continue
      const liveBot = rt.botOf?.(bid)
      if (!liveBot || liveBot.externalAccess === true) continue
      let liveMem = null
      try {
        liveMem = hostHandle.read(ownScopeDesc(liveBot), refFile)
      } catch {
        liveMem = null
      }
      if (!liveMem || (liveMem.type !== 'user' && liveMem.type !== 'feedback') || liveMem.type !== refType) continue
      if (liveMem.workspace) continue
      if (!Array.isArray(liveMem.sources) || liveMem.sources.length < 1) continue
      if (secretGuard(`${liveMem.file}\n${liveMem.workspace ?? ''}\n${liveMem.name}\n${liveMem.description}\n${liveMem.content}`)) continue
      if (memoryEvidenceDigest(liveMem) !== refDigest) continue
      seenBotIds.add(bid)
      const rawBotName = liveBot.name || bid
      matchedEntries.push({
        botId: bid,
        botName: secretGuard(rawBotName) ? bid : rawBotName,
        memory: liveMem,
      })
    }
    return verifyCorroboratedEvidenceRecords(matchedEntries)
  }

  async function promoteTeamMemory({ file, name, type, description, content, expectedBase, hashFn, proposalBotId, evidenceRefs, beforeCommitCheck }) {
    if (!hostHandle) throw new Error('Memory engine is not ready')
    if (rt.readOnly?.() !== undefined) {
      throw Object.assign(new Error(rt.readOnly()), { code: 'bot/read-only' })
    }
    if (type !== 'user' && type !== 'feedback') {
      throw new Error('Only user and feedback memories can be promoted to team memory')
    }
    if (secretGuard(`${file}\n${name}\n${description}\n${content}`)) {
      throw new Error('This team memory proposal looks like it holds a secret')
    }
    const targetScope = teamScopeDesc({ readonly: false })
    let priorEntry = null
    let verifiedLive = null
    const written = await hostHandle.write(
      targetScope,
      { file, name, type, description, content },
      {
        source: 'dream-learning',
        protectPinned: true,
        beforeWrite(current) {
          priorEntry = current
          if (rt.readOnly?.() !== undefined) {
            throw Object.assign(new Error(rt.readOnly()), { code: 'bot/read-only' })
          }
          if (secretGuard(`${file}\n${name}\n${description}\n${content}`)) {
            throw new Error('This team memory proposal looks like it holds a secret')
          }
          if (proposalBotId !== undefined) {
            const creator = rt.botOf?.(proposalBotId)
            if (!creator || creator.externalAccess === true || rt.deletingBots?.has?.(proposalBotId) === true || isWorkerSession(proposalBotId)) {
              throw new Error('The Bot that proposed this team memory change is no longer eligible')
            }
          }
          if (Array.isArray(evidenceRefs)) {
            verifiedLive = inspectLiveTeamEvidence(evidenceRefs)
            if (!verifiedLive.ok) {
              throw new Error('This team memory proposal is no longer corroborated by at least two internal Bots')
            }
          }
          if (typeof beforeCommitCheck === 'function') beforeCommitCheck()
          if (current?.pinned === true) {
            throw new Error('This team memory entry is pinned and cannot be changed')
          }
          if (current && secretGuard(`${current.name}\n${current.description}\n${current.content}`)) {
            throw new Error('Existing team memory entry holds a protected secret and cannot be overwritten automatically')
          }
          if (typeof expectedBase === 'string' && typeof hashFn === 'function') {
            const liveBase = current
              ? hashFn(`${current.type}\n${current.name}\n${current.description}\n${current.content}`)
              : hashFn('')
            if (liveBase !== expectedBase) {
              throw new Error(`${file} changed in team memory since this was proposed`)
            }
          }
        },
      },
    )
    await appendPanelJournal(targetScope, {
      id: randomUUID(),
      time: new Date().toISOString(),
      op: priorEntry ? 'replace' : 'add',
      scope: 'team',
      file: written.file,
      meta: { name: written.name, type: written.type, description: written.description, pinned: false },
      ...(priorEntry ? { before: priorEntry.content } : {}),
      text: written.content,
      by: 'user',
    })
    const ids = new Set(Object.keys(state.bots ?? {}))
    for (const key of summaries.keys()) {
      if (!rt.roomOf?.(key)) ids.add(key)
    }
    await Promise.all([...ids].map(id => invalidateSummary(id)))
    return verifiedLive
      ? { ...written, verifiedBots: verifiedLive.bots, verifiedCount: verifiedLive.rootSourceCount }
      : written
  }

  function attach() {
    const handle = candidate.createHost({
      hostId: 'dk-dsh-bots',
      dataDir: engineDataDir,
      history: historyAdapter,
      resolveTaskSource,
      ...(typeof config.extractDebounceMs === 'number' ? { extractDebounceMs: config.extractDebounceMs } : {}),
      ...(typeof config.selectorTimeoutMs === 'number' ? { selectorTimeoutMs: config.selectorTimeoutMs } : {}),
      ...(typeof config.maxCombinedIndexBytes === 'number' ? { maxCombinedIndexBytes: config.maxCombinedIndexBytes } : {}),
      ...(typeof config.maxTurnRecallChars === 'number' ? { maxTurnRecallChars: config.maxTurnRecallChars } : {}),
      // Boolean keeps the adapter contract; the callback follows live preference
      // and effective-scope changes without recreating the engine host.
      autoDreamEnabled: candidate.embedded ? config.autoDreamEnabled !== false && config.memoryReview !== false : rt.autoDreamEnabled?.() === true,
      isAutoDreamEnabled: () => rt.autoDreamEnabled?.() === true,
      ...(typeof config.dreamMinHours === 'number' ? { dreamMinHours: config.dreamMinHours } : {}),
      ...(typeof config.dreamMinSessions === 'number' ? { dreamMinSessions: config.dreamMinSessions } : {}),
      ...(typeof config.dreamMinTurns === 'number' ? { dreamMinTurns: config.dreamMinTurns } : {}),
      ...(typeof config.dreamMinCompactions === 'number' ? { dreamMinCompactions: config.dreamMinCompactions } : {}),
      async complete({ scopeKey, sessionId, purpose, system, messages, signal }) {
        const bot = pickBotForCall(scopeKey, sessionId)
        if (!bot) throw new Error('No Bot is available to run memory engine model call')
        const route = splitRef(state.prefs?.memoryReviewModel)
        const reviewRoute = route?.model && !rt.isLocalAgentRoute?.(route.provider) ? route : undefined
        const text = (messages ?? []).map(m => textOf(m.content)).filter(Boolean).join('\n\n')
        const reply = await rt.botShot(
          bot,
          system,
          text,
          {
            sessionId: sessionId ?? rt.chatOf?.(bot.id) ?? bot.id,
            kind: 'memory',
            purpose,
            cacheKey: `mem-engine:${purpose}:${scopeKey ?? bot.id}`,
          },
          { reviewRoute, signal },
        )
        return { reply }
      },
      resolveContext,
      guards: {
        containsSecret(text) {
          return secretGuard(text)
        },
        onMemoryChanged({ scopeKey, source, op }) {
          invalidateBridgeScopeSessions(scopeKey, { notifyEngine: false })
          if (op === 'clear') {
            if (typeof scopeKey === 'string' && scopeKey.startsWith('bot:')) {
              news.delete(scopeKey.slice(4))
            } else if (typeof scopeKey === 'string' && scopeKey.startsWith('group:')) {
              news.delete(scopeKey.slice(6))
            }
            return
          }
          if (typeof scopeKey === 'string' && scopeKey.startsWith('bot:')) {
            news.set(scopeKey.slice(4), { text: `Memory updated (${source ?? 'engine'})`, at: Date.now() })
          } else if (typeof scopeKey === 'string' && scopeKey.startsWith('group:')) {
            news.set(scopeKey.slice(6), { text: `Memory updated (${source ?? 'engine'})`, at: Date.now() })
          }
        },
        onDreamComplete(event) {
          try {
            return Promise.resolve(rt.onAutoDreamComplete?.(event)).catch(error => {
              rt.warn?.('ds-bot: dream-learning hook failed: %s', error?.message ?? error)
            })
          } catch (error) {
            rt.warn?.('ds-bot: dream-learning hook failed: %s', error?.message ?? error)
            return undefined
          }
        },
        // `dream-learning.js` consumes `event.proposalHints` via `onAutoDreamComplete`.
        onProposal() {},
      },
    })

    let adaptedTools
    try {
      const required = ['getToolDefinitions', 'getPromptGuidance', 'prepareTurn', 'onTurnEnd', 'invalidateSession',
        'setActiveTurn', 'getActiveTurn', 'flushBeforeCompaction', 'list', 'read', 'write', 'delete', 'dream',
        'archiveScope', 'rollback', 'setPinned', 'dispose']
      if (required.some(key => typeof handle?.[key] !== 'function')) throw new Error('Incomplete memory host contract')
      const rawTools = handle.getToolDefinitions({ includeHistorySearch: false, resolveScopeForTool })
      const names = ['memory_list', 'memory_read', 'memory_write', 'memory_delete']
      if (rawTools.length !== names.length || names.some(name => !rawTools.some(t => t.name === name && typeof t.execute === 'function'))) {
        throw new Error('Invalid memory tool definitions')
      }
      const beforeToolExecute = async (rawDef, args, exec) => {
        await rt.load?.()
        const action = rawDef.name === 'memory_list' ? 'list'
          : rawDef.name === 'memory_read' ? 'read'
            : rawDef.name === 'memory_delete' ? 'delete'
              : 'write'
        const resolved = resolveScopeForTool(args, exec, action)
        const scopes = resolved?.scopes ?? (resolved?.scope ? [resolved.scope] : [])
        if (scopes.some(scope => scope?.kind === 'group')) await rt.loadSecrets?.()
      }
      adaptedTools = rawTools.map(rawDef => adaptEngineTool(rawDef, beforeToolExecute))
    } catch (error) {
      handle?.dispose?.()
      throw error
    }
    hostHandle = handle
    const exposedTools = adaptedTools
    // Narrow project-scoped facade for approved Worker knowledge. Workers get
    // no raw engine handle or arbitrary scope selector, and only the bundled
    // engine exposes this surface. Grant/approval checks belong to the caller.
    const projectScope = (botId, projectId, readonly) => {
      if (!rt.botOf?.(botId)) throw new Error('Unknown Bot for project memory.')
      if (typeof projectId !== 'string' || !/^[a-f0-9]{64}$/.test(projectId)) {
        throw new Error('Invalid project memory key.')
      }
      const safeBot = safeId(botId)
      return {
        scopeKey: `worker-project:${safeBot}:${projectId}`,
        label: `Project memory ${projectId.slice(0, 12)}`,
        kind: 'project',
        storageDir: join(memRoot, 'projects', safeBot, projectId, 'engine'),
        readonly,
      }
    }
    const requireCurrentHandle = () => {
      if (hostHandle !== handle) throw new Error('Project memory is unavailable.')
    }
    const workerProjectMemory = candidate.embedded
      ? Object.freeze({
          async listProject(botId, projectId) {
            requireCurrentHandle()
            return handle.list(projectScope(botId, projectId, true))
          },
          readProject(botId, projectId, file) {
            requireCurrentHandle()
            return handle.read(projectScope(botId, projectId, true), file) ?? null
          },
          async writeProject(botId, projectId, input) {
            requireCurrentHandle()
            if (rt.readOnly?.() !== undefined) throw new Error('Project memory is read-only.')
            const scope = projectScope(botId, projectId, false)
            return handle.write(scope, input, { source: 'worker project approval' })
          },
        })
      : null
    if (workerProjectMemory) rt.workerProjectMemory = workerProjectMemory
    const subscriptions = []
    detach = () => {
      detach = null
      rt.externalMemoryBridge = null
      if (workerProjectMemory && rt.workerProjectMemory === workerProjectMemory) rt.workerProjectMemory = undefined
      hostHandle = null
      activeTurns.clear()
      lastPrepared.clear()
      residentStateBySession.clear()
      trackedScopesBySession.clear()
      bridgeGenerationBySession.clear()
      inFlightPrepareCount.clear()
      disposedPendingCleanup.clear()
      pendingDreamPlans.clear()
      workspaceTagCache.clear()
      for (const off of subscriptions) off?.()
      try { handle.dispose() } catch (error) { rt.warn?.('Memory engine dispose failed: %s', error.message) }
      for (const def of exposedTools) rt.removeTeamTool?.(def.name)
    }
    for (const def of exposedTools) {
      rt.addTeamTool?.(def)
    }

    const isCommittedSnapshot = (message, epoch, kind) =>
      message?.source?.kind === kind &&
      message?.source?.pending !== true &&
      message?.source?.failed !== true &&
      (epoch === 0 ? true : (message.source?.epoch ?? 0) >= epoch)

    subscriptions.push(ctx.on('agent/pre-step', async ({ agent, turn, step, signal, modelSelection }, next) => {
      if (isWorkerSession(agent?.id)) return next()
      const decision = await next()
      if (hostHandle !== handle || decision?.kind === 'reject' || signal?.aborted || !Array.isArray(decision?.messages)) {
        return decision
      }
      await rt.load()
      const sessionId = agent?.id
      if (!sessionId || !rt.isBotSession?.(sessionId)) return decision
      const bot = rt.botOf(rt.selfOf(sessionId))
      if (!bot) return decision
      const roomId = roomIdOf(sessionId)
      if (roomId !== undefined) {
        await rt.loadSecrets?.()
        if (rt.groupVaultUnavailable?.()) {
          return { ...decision, messages: decision.messages.map(m => rt.projectGroupMemoryMessage(sessionId, m)) }
        }
      }

      const effectiveTurn = turn ?? rt.live?.get(sessionId)?.turn
      if (Number.isFinite(effectiveTurn)) {
        hostHandle.setActiveTurn(sessionId, effectiveTurn)
      }

      const member = roomId !== undefined && rt.roomOf(roomId)?.members.includes(bot.id) === true
      const residentKind = member ? GROUP_MEMORY_SOURCE : OWN_MEMORY_SOURCE

      let derivedHistory
      const historyOf = () => {
        if (derivedHistory === undefined) {
          try {
            derivedHistory = agent.session?.deriveMessages?.() ?? []
          } catch {
            derivedHistory = []
          }
        }
        return derivedHistory
      }

      const said = decision.messages.findLast(isRecallTrigger)
      const saidKey = said?.id ?? (said ? textOf(said.content).slice(0, 80) : '')
      const userText = said ? extractRecallQuery(said, { group: member }) : ''
      let epoch = contextRuntime.epochOf(sessionId)
      let prepared
      let hasResident = false
      let triggerKey = ''
      let settledWithoutPrepare = false
      let retryExhausted = false

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const prevResident = residentStateBySession.get(sessionId)
        const sameEpochResident =
          prevResident && prevResident.epoch === epoch && prevResident.residentKind === residentKind
            ? prevResident
            : null

        hasResident =
          decision.messages.some(m => isCommittedSnapshot(m, epoch, residentKind)) ||
          historyOf().some(m => isCommittedSnapshot(m, epoch, residentKind))

        if (hasResident && !sameEpochResident?.emittedNonEmpty) {
          residentStateBySession.set(sessionId, {
            epoch,
            residentKind,
            emittedNonEmpty: true,
            checkedEmpty: false,
          })
        }

        // Only invalidate when a previously emitted non-empty resident snapshot for
        // this (sessionId, epoch) was dropped by a host/CLI replay.
        const droppedResident = Boolean(sameEpochResident?.emittedNonEmpty && !hasResident)
        if (droppedResident) {
          hostHandle.invalidateSession(sessionId)
        }

        triggerKey = `${epoch}:${saidKey}`
        const isStepOne = step !== undefined ? step === 1 : lastPrepared.get(sessionId) !== triggerKey
        const residentSettled = hasResident || Boolean(sameEpochResident?.checkedEmpty)
        if (!isStepOne && residentSettled) {
          settledWithoutPrepare = true
          break
        }

        const bridgeGen = ensureBridgeGen(sessionId)
        inFlightPrepareCount.set(sessionId, (inFlightPrepareCount.get(sessionId) ?? 0) + 1)
        let staleAfterAwait = false
        try {
          prepared = await hostHandle.prepareTurn({
            sessionId,
            session: agent.session,
            turn: effectiveTurn,
            epoch,
            userText,
            modelSelection,
            signal,
          })
          staleAfterAwait =
            hostHandle !== handle || bridgeGenerationBySession.get(sessionId) !== bridgeGen
        } finally {
          const left = (inFlightPrepareCount.get(sessionId) ?? 1) - 1
          if (left <= 0) {
            inFlightPrepareCount.delete(sessionId)
            if (disposedPendingCleanup.delete(sessionId)) {
              bridgeGenerationBySession.delete(sessionId)
            }
          } else {
            inFlightPrepareCount.set(sessionId, left)
          }
        }
        if (staleAfterAwait) {
          return roomId !== undefined
            ? { ...decision, messages: decision.messages.map(m => rt.projectGroupMemoryMessage(sessionId, m)) }
            : decision
        }
        const latestEpoch = contextRuntime.epochOf(sessionId)
        if (latestEpoch === epoch) break
        if (attempt === 0 && hostHandle === handle) {
          epoch = latestEpoch
          derivedHistory = undefined
          continue
        }
        retryExhausted = true
      }

      if (settledWithoutPrepare || retryExhausted) {
        return roomId !== undefined
          ? { ...decision, messages: decision.messages.map(m => rt.projectGroupMemoryMessage(sessionId, m)) }
          : decision
      }

      lastPrepared.set(sessionId, triggerKey)
      if (!prepared) return decision
      const emittedNonEmpty = Boolean(hasResident || prepared.residentIndex)
      residentStateBySession.set(sessionId, {
        epoch,
        residentKind,
        emittedNonEmpty,
        checkedEmpty: !emittedNonEmpty,
      })

      const front = []
      if (prepared.residentIndex && !hasResident) {
        const heading = member ? GROUP_HEADING : OWN_HEADING
        const snapText = `${heading}\n\n${prepared.residentIndex}`
        front.push(
          createUserMessage({
            content: [{ type: 'text', text: snapText }],
            source: {
              kind: residentKind,
              form: 'snapshot',
              epoch,
              sections: [{ name: residentKind, text: snapText }],
            },
          }),
        )
      }
      const recallBlocks = [prepared.recalledText, prepared.historyText].filter(Boolean).join('\n\n')
      if (recallBlocks) {
        front.push(
          createUserMessage({
            content: [{ type: 'text', text: recallBlocks }],
            source: {
              kind: MEMORY_RECALL_SOURCE,
              form: 'snapshot',
              epoch,
              ids: prepared.selectedFiles ?? [],
              sections: [{ name: MEMORY_RECALL_SOURCE, text: recallBlocks }],
            },
          }),
        )
      }

      if (front.length === 0 && roomId === undefined) return decision
      const out = front.length === 0 ? decision.messages : [...front, ...decision.messages]
      return {
        ...decision,
        messages: roomId !== undefined ? out.map(m => rt.projectGroupMemoryMessage(sessionId, m)) : out,
      }
    }))

    subscriptions.push(ctx.on('agent/status', ({ agent, status }) => {
      if (hostHandle !== handle) return
      const sessionId = agent?.id
      if (isWorkerSession(sessionId)) return
      if (!sessionId || !rt.isBotSession?.(sessionId)) return
      if (status !== 'idle') {
        const currentTurn = rt.live?.get(sessionId)?.turn ?? hostHandle.getActiveTurn(sessionId)
        if (Number.isFinite(currentTurn)) {
          activeTurns.set(sessionId, currentTurn)
          hostHandle.setActiveTurn(sessionId, currentTurn)
        }
        return
      }
      const finishedTurn = activeTurns.get(sessionId) ?? hostHandle.getActiveTurn(sessionId)
      activeTurns.delete(sessionId)
      void hostHandle
        .onTurnEnd({
          sessionId,
          session: agent.session,
          turn: finishedTurn ?? undefined,
        })
        .catch(error => rt.warn?.('ds-bot: memory engine onTurnEnd failed for %s: %s', sessionId, error))
    }))

    subscriptions.push(ctx.on('agent/disposed', ({ agent } = {}) => {
      if (hostHandle !== handle) return
      const ids = new Set([agent?.id, agent?.session?.id].filter(Boolean))
      for (const sid of ids) {
        activeTurns.delete(sid)
        lastPrepared.delete(sid)
        residentStateBySession.delete(sid)
        trackedScopesBySession.delete(sid)
        bumpBridgeSession(sid, { dispose: true })
        if (typeof handle.disposeSession === 'function') handle.disposeSession(sid)
        else handle.invalidateSession?.(sid)
      }
    }))

    rt.externalMemoryBridge = {
      engineId: candidate.engineId,
      handle,
      systemPromptText(context) {
        const sessionId = context?.agent?.id
        if (sessionId === undefined || isWorkerSession(sessionId) || isExternalSessionId(sessionId) || !rt.botOf(rt.selfOf(sessionId))) return ''
        return handle.getPromptGuidance({
          toolNames: ['memory_list', 'memory_read', 'memory_write', 'memory_delete'],
          historyToolName: 'read_own_chat',
        })
      },
      invalidateSession(sessionId) {
        lastPrepared.delete(sessionId)
        residentStateBySession.delete(sessionId)
        bumpBridgeSession(sessionId)
        handle.invalidateSession(sessionId)
      },
      renewMemory(sessionId) {
        if (!sessionId || isWorkerSession(sessionId) || isExternalSessionId(sessionId)) return
        lastPrepared.delete(sessionId)
        residentStateBySession.delete(sessionId)
        bumpBridgeSession(sessionId)
        handle.invalidateSession(sessionId)
      },
      freshMemoryView(sessionId) {
        if (!sessionId || isWorkerSession(sessionId) || isExternalSessionId(sessionId)) return undefined
        const bot = rt.botOf(rt.selfOf(sessionId))
        if (!bot) return undefined
        const roomId = roomIdOf(sessionId)
        const room = roomId ? rt.roomOf(roomId) : undefined
        const member = room !== undefined && room.members.includes(bot.id)
        const readIndex = (dir) => {
          try {
            return readFileSync(join(dir, 'MEMORY.md'), 'utf8').trim()
          } catch {
            return ''
          }
        }
        const ownIdx = readIndex(botEngineDir(bot.id))
        const teamIdx = readIndex(teamEngineDir())
        const parts = [
          ownIdx ? `### ${bot.name}\n${ownIdx}` : '',
          teamIdx ? `### Team memory\n${teamIdx}` : '',
        ].filter(Boolean)
        const own = parts.length > 0 ? `${OWN_HEADING}\n\n${parts.join('\n\n')}` : ''
        let group
        if (member && room) {
          const groupIdx = readIndex(groupEngineDir(room.id))
          group = groupIdx ? `${GROUP_HEADING}\n\n${groupIdx}` : ''
        }
        return {
          own: roomId !== undefined ? rt.projectMemoryForGroup?.(roomId, own) ?? own : own,
          ...(group === undefined ? {} : { group: rt.projectMemoryForGroup?.(roomId, group) ?? group }),
        }
      },
      async flushBeforeCompaction(sessionId, opts = {}) {
        if (!sessionId || isWorkerSession(sessionId) || isExternalSessionId(sessionId) || !rt.isBotSession?.(sessionId)) return null
        return handle.flushBeforeCompaction({ sessionId, ...opts })
      },
      async archiveBotMemory(botId) {
        const bot = rt.botOf(botId)
        news.delete(botId)
        summaries.delete(botId)
        summaryFailures.delete(botId)
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        const targetDir = join(memRoot, 'archive', `engine-bot-${safeId(botId)}-${stamp}`)
        return handle.archiveScope(bot ? ownScopeDesc(bot) : { scopeKey: `bot:${botId}`, storageDir: botEngineDir(botId) }, targetDir)
      },
      async archiveGroupMemory(room) {
        if (!room?.id) return { archived: false, path: null }
        news.delete(room.id)
        summaries.delete(room.id)
        summaryFailures.delete(room.id)
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        const targetDir = join(memRoot, 'archive', `engine-group-${safeId(room.id)}-${stamp}`)
        return handle.archiveScope(groupScopeDesc(room), targetDir)
      },
      hasGroupMemory(roomId) {
        return existsSync(join(groupEngineDir(roomId), 'MEMORY.md'))
      },
      memoryNews() {
        return Object.fromEntries(
          [...news].map(([id, entry]) => [
            id,
            rt.roomOf(id) === undefined ? entry : { ...entry, text: rt.projectMemoryForGroup?.(id, entry.text) ?? entry.text },
          ]),
        )
      },
      memoryEndpoint,
      memoryAdd,
      memoryEdit,
      learningMemoryLines,
      learningMemoryRecords,
      learningCrossBotSnapshot,
      inspectLiveSkillEvidence,
      inspectLiveTeamEvidence,
      promoteTeamMemory,
    }

  }

  try {
    attach()
    return detach
  } catch (error) {
    detach?.()
    throw error
  }
}
