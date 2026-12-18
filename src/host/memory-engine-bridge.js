// The Bots-private engine never resolves a service from the DSH profile.
// Its installed, enabled instance takes over prompt guidance, step-1
// injection, post-turn extraction, compaction sync flush, panel endpoints, and
// Bot memory tools (`memory_list`, `memory_read`, `memory_write`, `memory_delete`).
// Unloading or disabling the external engine cleanly restores built-in memory.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { memoryPackages } from './memory-packages.js'
import { createMemoryEngine as createEmbeddedMemoryEngine } from './embedded-memory/bots.js'
import { access, appendFile, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { install as ensureContextRuntime } from './context-runtime.js'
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
const isWorkerSession = sessionId =>
  typeof sessionId === 'string' && sessionId.startsWith(WORKER_SESSION_PREFIX)
const EMBEDDED_ENGINE_ID = 'dk-dsh-mem'
const EMBEDDED_MARKER = '.embedded-engine.json'
const embeddedCandidate = Object.freeze({
  engineId: EMBEDDED_ENGINE_ID,
  version: '0.0.2',
  embedded: true,
  createHost: adapter => createEmbeddedMemoryEngine().createHost(adapter),
})

async function pathExists(path) {
  try {
    await access(path)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false
    throw error
  }
}

// The bundled engine is the default only for a genuinely new Bots home, then
// remembered by its own marker. A home with an engine registry, the previous
// dk-dsh-mem marker, state, or any older memory data keeps its existing choice.
// This probe is asynchronous: startup must never block on synchronous memory IO.
async function defaultEmbeddedEligible(home, selected) {
  if (selected && selected !== 'auto' && selected !== EMBEDDED_ENGINE_ID) return false
  if (await pathExists(join(home, 'plugins', 'memory', 'registry.json'))) return false
  if (await pathExists(join(home, 'capabilities', 'dk-dsh-mem.json'))) return false
  if (await pathExists(join(home, 'memory', EMBEDDED_MARKER))) return true
  if (await pathExists(join(home, 'state.json'))) return false
  const memoryRoot = join(home, 'memory')
  if (!await pathExists(memoryRoot)) return true
  try {
    return (await readdir(memoryRoot)).length === 0
  } catch {
    return false
  }
}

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

function adaptEngineTool(rawDef) {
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
  if (config.memory === false || config.memoryEngine === 'builtin') return

  const eligible = defaultEmbeddedEligible(home, config.memoryEngine)
  let embeddedDetach = null
  let generation = 0
  let starting = null
  let closed = false
  const stopEmbedded = () => {
    generation += 1
    const detach = embeddedDetach
    embeddedDetach = null
    try { detach?.() } catch (error) { rt.warn?.('ds-bot: embedded memory dispose failed: %s', error.message) }
  }
  const startEmbedded = async () => {
    const atGeneration = generation
    if (embeddedDetach || !await eligible || closed || rt.readOnly?.() !== undefined) return
    const packagesView = packages.view()
    if (packagesView.active || packagesView.failed) return
    try {
      const detach = mountEngine(rt, embeddedCandidate)
      const memoryDir = join(home, 'memory')
      const markerPath = join(memoryDir, EMBEDDED_MARKER)
      const temporary = `${markerPath}.${randomUUID()}.tmp`
      try {
        await mkdir(memoryDir, { recursive: true, mode: 0o700 })
        await writeFile(temporary,
          JSON.stringify({ engineId: EMBEDDED_ENGINE_ID, version: embeddedCandidate.version }) + '\n',
          { encoding: 'utf8', mode: 0o600 })
        if (closed || generation !== atGeneration) {
          await unlink(temporary).catch(() => {})
          detach()
          return
        }
        await rename(temporary, markerPath)
      } catch (error) {
        await unlink(temporary).catch(() => {})
        detach()
        throw error
      }
      if (closed || generation !== atGeneration) {
        detach()
        return
      }
      embeddedDetach = detach
    } catch (error) {
      rt.warn?.('ds-bot: embedded memory unavailable, using built-in memory: %s', error.message)
    }
  }
  const ensureEmbedded = () => {
    if (starting) return starting
    starting = startEmbedded().catch((error) => {
      rt.warn?.('ds-bot: embedded memory unavailable, using built-in memory: %s', error?.message ?? error)
    }).finally(() => {
      starting = null
    })
    return starting
  }
  const packageView = () => {
    const view = packages.view()
    return embeddedDetach ? { ...view, embedded: true } : view
  }
  const packages = memoryPackages({
    home, selected: config.memoryEngine,
    mount: candidate => {
      // Installing/enabling an external engine supersedes the bundled one.
      stopEmbedded()
      return mountEngine(rt, candidate)
    },
    readOnly: () => rt.readOnly?.() !== undefined,
    warn: (message, error) => rt.warn?.('ds-bot: %s: %s', message, error.message),
  })
  // Install stays synchronous and IO-free. Begin the asynchronous probe now;
  // startup/tests that need the selected engine before continuing can await
  // `rt.externalMemoryEngineActive.ready()`.
  void ensureEmbedded()
  rt.externalMemoryEngineActive.ready = ensureEmbedded
  ctx.effect(() => () => {
    closed = true
    stopEmbedded()
    packages.close()
  }, 'ds-bot: private memory engine')
  rt.memoryPackageView = packageView
  rt.manageMemoryPackage = async body => {
    const result = await packages.manage(body)
    // Inspection returns the review candidate; mutations return the view.
    if (body?.action === 'inspect') return result
    return embeddedDetach ? { ...result, embedded: true } : result
  }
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
  const keeperOf = room => rt.botOf(room?.admin) ?? (room?.members ?? []).map(id => rt.botOf(id)).find(Boolean)
  const writesTeam = botId => rt.isMain?.(botId) === true || Object.values(state.rooms ?? {}).some(room => room.admin === botId)
  const languageNow = () => rt.uiLanguage?.() ?? 'the language most entries are written in'

  const ownScopeDesc = (bot, { readonly = false } = {}) => ({
    scopeKey: `bot:${bot.id}`,
    label: bot.name,
    kind: 'bot',
    storageDir: botEngineDir(bot.id),
    readonly,
  })
  const groupScopeDesc = (room, { readonly = false } = {}) => ({
    scopeKey: `group:${room.id}`,
    label: room.name,
    kind: 'group',
    storageDir: groupEngineDir(room.id),
    readonly,
  })
  const teamScopeDesc = ({ readonly = true } = {}) => ({
    scopeKey: 'team',
    label: 'Team memory',
    kind: 'team',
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
    if (typeof scopeKey === 'string' && scopeKey.startsWith('bot:')) {
      const botId = scopeKey.slice(4)
      const bot = rt.botOf(botId)
      if (!bot) return []
      const list = []
      const seen = new Set()
      const push = (sid) => {
        if (typeof sid === 'string' && sid !== '' && !seen.has(sid)) {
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
    if (typeof scopeKey === 'string' && scopeKey.startsWith('group:')) {
      const roomId = scopeKey.slice(6)
      const room = rt.roomOf(roomId)
      if (!room) return []
      const keeper = keeperOf(room)
      if (keeper && typeof rt.partsOf === 'function') {
        const parts = rt.partsOf(keeper.id, room.id) ?? []
        if (parts.length > 0) {
          return parts.map(p => p.sessionId).filter(Boolean)
        }
      }
      const list = []
      const seen = new Set()
      const push = (sid) => {
        if (typeof sid === 'string' && sid !== '' && !seen.has(sid)) {
          seen.add(sid)
          list.push(sid)
        }
      }
      for (const p of room.parts ?? []) push(p.sessionId)
      push(rt.sessionOfRoom?.(room))
      if (keeper && room.sessions?.[keeper.id]) push(room.sessions[keeper.id])
      for (const sid of Object.values(room.sessions ?? {})) {
        if (list.length === 0) push(sid)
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

  const historyAdapter = {
    async getConversationTurnsSince(scopeKey, sessionId, afterCursor = 0, limit = 40, { trustedOnly = true } = {}) {
      const { turns } = await readSessionTranscript(sessionId, { trustedOnly })
      const enriched = turns.map((item) => ({
        ...item,
        id: assignEventId(scopeKey, item.sessionId, item.seq),
        scopeKey,
        toolName: '',
      }))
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
  const activeTurns = new Map()
  const lastPrepared = new Map()
  const dismissedUndo = new Set()

  const summaryPath = id => join(memRoot, 'summaries', `${safeId(id)}.json`)
  const panelJournalPath = (scopeDesc) =>
    scopeDesc.kind === 'bot' && rt.isPrivate?.(scopeDesc.scopeKey.slice(4))
      ? join(scopeDesc.storageDir, 'panel-journal.jsonl')
      : join(memRoot, 'engine-panel-journal.jsonl')

  async function appendPanelJournal(scopeDesc, row) {
    if (rt.readOnly?.() !== undefined) return
    const path = panelJournalPath(scopeDesc)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    await appendFile(path, JSON.stringify(row) + '\n', { encoding: 'utf8', mode: 0o600 }).catch(() => {})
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

  function resolveContext({ sessionId } = {}) {
    if (isWorkerSession(sessionId)) return null
    if (!sessionId || !rt.isBotSession?.(sessionId)) return null
    const bot = rt.botOf(rt.selfOf(sessionId))
    if (!bot) return null
    const roomId = roomIdOf(sessionId)
    const room = roomId ? rt.roomOf(roomId) : undefined
    const member = room !== undefined && room.members.includes(bot.id)
    const reviewAllowed = config.memoryReview !== false && state.prefs?.memoryReview !== false
    const autoRecallAllowed = state.prefs?.memoryAutoRecall !== false
    const teamWritable = writesTeam(bot.id)

    if (member) {
      const keeper = keeperOf(room)
      const groupScope = groupScopeDesc(room, { readonly: false })
      return {
        writeScope: groupScope,
        readScopes: [
          ownScopeDesc(bot, { readonly: false }),
          groupScope,
          teamScopeDesc({ readonly: !teamWritable }),
        ],
        allowExtract: keeper?.id === bot.id && reviewAllowed,
        allowAutoRecall: autoRecallAllowed,
      }
    }

    const own = ownScopeDesc(bot, { readonly: false })
    return {
      writeScope: own,
      readScopes: [own, teamScopeDesc({ readonly: !teamWritable })],
      allowExtract: reviewAllowed,
      allowAutoRecall: autoRecallAllowed,
    }
  }

  function resolveScopeForTool(args, exec, action) {
    const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id
    if (isWorkerSession(sessionId)) return { error: 'Workers have no memory authorization.' }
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
      if (rt.isPrivate?.(targetBot.id)) {
        return { error: 'That Bot is private. Ask the user to share what you need.' }
      }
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
      const raw = await rt.botShot(keeper, SUMMARY_SYSTEM, promptText, panel.tag)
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
    const entriesByTag = Object.fromEntries(
      Object.entries(listedByTag).map(([tag, listed]) => [tag, listed.memories]),
    )
    const hash = createHash('sha256')
      .update(JSON.stringify([language, entries.map(e => [e.scope, e.file, e.text])]))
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
      meta: { name: existing.name, type: existing.type, description: existing.description, pinned: existing.pinned },
      text: existing.content,
      by: 'user',
    })
    return memoryView(panelBody(panel))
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
    const panel = panelOf(body)
    const scopeDesc = panel.scopes[body.scope] ?? panel.scopes[panel.group ? 'group' : 'own']
    if (!scopeDesc) throw new Error('Unknown memory')
    const res = await hostHandle.dream(scopeDesc, { force: body.force !== false })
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
    const answer = parseAsk(await rt.botShot(panel.keeper, askSystem(panel.group), rawPrompt, panel.tag))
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
    const toLines = listed => listed.memories.map(m => `${m.name}: ${m.content.trim()}`)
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

  function attach() {
    const handle = candidate.createHost({
      hostId: 'dk-dsh-bots',
      dataDir: engineDataDir,
      history: historyAdapter,
      ...(typeof config.extractDebounceMs === 'number' ? { extractDebounceMs: config.extractDebounceMs } : {}),
      ...(typeof config.selectorTimeoutMs === 'number' ? { selectorTimeoutMs: config.selectorTimeoutMs } : {}),
      ...(typeof config.autoDreamEnabled === 'boolean' ? { autoDreamEnabled: config.autoDreamEnabled } : {}),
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
        onMemoryChanged({ scopeKey, source }) {
          if (typeof scopeKey === 'string' && scopeKey.startsWith('bot:')) {
            news.set(scopeKey.slice(4), { text: `Memory updated (${source ?? 'engine'})`, at: Date.now() })
          } else if (typeof scopeKey === 'string' && scopeKey.startsWith('group:')) {
            news.set(scopeKey.slice(6), { text: `Memory updated (${source ?? 'engine'})`, at: Date.now() })
          }
        },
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
      adaptedTools = rawTools.map(adaptEngineTool)
    } catch (error) {
      handle?.dispose?.()
      throw error
    }
    hostHandle = handle
    const botMemoryTools = candidate.embedded ? createBotMemoryAdapters() : []
    const exposedTools = [...adaptedTools, ...botMemoryTools]

    // Keep the public Bot memory tool names and their user-facing authorization
    // rules while storing entries through the bundled engine. The raw entry
    // tools above remain available for the engine's own file-oriented workflow.
    function createBotMemoryAdapters() {
      const toolError = (message, code = 'memory/refused') => Object.assign(new Error(message), { code })
      const sessionOf = exec => exec?.agent?.session?.id ?? exec?.agent?.id
      const targetFor = async (args, exec, action) => {
        const sessionId = sessionOf(exec)
        if (isWorkerSession(sessionId)) throw toolError('Workers have no memory authorization.', 'MEMORY_SCOPE_ERROR')
        if (!hostHandle) throw toolError('Memory engine is unavailable.', 'memory/failed')
        await rt.load?.()
        const resolved = resolveScopeForTool(args, exec, action)
        if (resolved?.error) throw toolError(resolved.error, 'MEMORY_SCOPE_ERROR')
        return { sessionId, ...resolved }
      }
      const checkedText = raw => {
        const text = cleanEntry(raw ?? '')
        if (text === '') throw toolError('Write the entry to save.', 'memory/empty')
        if (text.length > MEMORY_LIMITS.entry) throw toolError(`An entry holds at most ${MEMORY_LIMITS.entry} characters; this one has ${text.length}.`, 'memory/refused')
        if (secretGuard(text)) throw toolError('This looks like a key, token, password, or ID number, which memory never keeps.', 'memory/refused')
        return text
      }
      const writeEntry = async (scope, input, opts) => {
        try {
          return await hostHandle.write(scope, input, opts)
        } catch (errorValue) {
          if (errorValue?.code === 'SECRET_DETECTED') {
            throw toolError('This looks like a key, token, password, or ID number, which memory never keeps.', 'memory/refused')
          }
          throw errorValue
        }
      }
      const findEntry = (memories, needle) => {
        const raw = String(needle ?? '').trim()
        if (!raw) return undefined
        return memories.find(m => m.content.trim() === raw) ??
          memories.find(m => m.name.trim() === raw) ??
          memories.find(m => m.content.includes(raw)) ??
          memories.find(m => m.name.includes(raw))
      }
      const topicStem = topic => slugFileFromTopic(String(topic ?? '').trim()).replace(/\.md$/i, '')
      const inTopic = (memory, topic) => {
        const stem = topicStem(topic)
        return !stem || memory.file === `${stem}.md` || memory.file.startsWith(`${stem}-`)
      }
      const freeFile = (topic, text, listed) => {
        const base = slugFileFromTopic(String(topic ?? '').trim() || text)
        if (!listed.some(m => m.file === base)) return base
        const stem = base.replace(/\.md$/i, '')
        for (let n = 2; ; n += 1) {
          const candidate = `${stem}-${n}.md`
          if (!listed.some(m => m.file === candidate)) return candidate
        }
      }
      const turnOf = sessionId => rt.live?.get(sessionId)?.turn

      return [
        defineTool({
          name: 'bot_remember',
          description: 'Save one durable entry to memory, or replace an existing entry with a corrected fact.',
          parameters: {
            text: { type: 'string', required: true, description: 'One self-contained fact or preference to remember.' },
            replace: { type: 'string', description: 'Text of an existing entry this one replaces.' },
            topic: { type: 'string', description: 'Optional subject used to group related entries.' },
            until: { type: 'string', description: 'Optional YYYY-MM-DD day when a temporary arrangement stops holding.' },
            pin: { type: 'boolean', description: 'Keep this entry permanently unless the user explicitly changes it.' },
            always: { type: 'boolean', description: 'Keep a team entry in what every Bot sees.' },
            scope: { type: 'string', description: 'Optional own, group, team, or another Bot scope.' },
          },
          output,
          isConcurrencySafe: () => false,
          async execute(args, exec) {
            const resolved = await targetFor(args, exec, 'write')
            const text = checkedText(args?.text)
            const scope = resolved.scope
            const listed = await hostHandle.list(scope)
            const replacement = String(args?.replace ?? '').trim()
            if (replacement) {
              const existing = findEntry(listed.memories, replacement)
              if (!existing) throw toolError(`No memory entry matches "${replacement}". Save it without replace to add it.`, 'memory/no-match')
              const written = await writeEntry(scope, {
                file: existing.file,
                name: existing.name,
                type: existing.type || 'project',
                description: text.replace(/\s+/g, ' ').slice(0, 110),
                content: text,
                pinned: args?.pin === true ? true : Boolean(existing.pinned),
              }, { source: 'bot_remember', sessionId: resolved.sessionId, turn: turnOf(resolved.sessionId) })
              return `Updated in ${scope.label}: ${written.content}. Other conversations see it at their next step; bot_recall finds it now.`
            }
            const written = await writeEntry(scope, {
              file: freeFile(args?.topic, text, listed.memories),
              name: String(args?.topic ?? '').trim() || text.slice(0, 48),
              type: 'project',
              description: text.replace(/\s+/g, ' ').slice(0, 110),
              content: text,
              ...(args?.pin === true ? { pinned: true } : {}),
            }, { source: 'bot_remember', sessionId: resolved.sessionId, turn: turnOf(resolved.sessionId) })
            return `Saved in ${scope.label}: ${written.content}. Other conversations see it at their next step; bot_recall finds it now.`
          },
        }),
        defineTool({
          name: 'bot_forget',
          description: 'Remove one saved memory entry when it is wrong or no longer true.',
          parameters: {
            entry: { type: 'string', required: true, description: 'The entry text, or a part only it contains.' },
            topic: { type: 'string', description: 'Optional subject that limits which entries are searched.' },
            always: { type: 'boolean', description: 'Target a team entry that every Bot sees.' },
            scope: { type: 'string', description: 'Optional own, group, team, or another Bot scope.' },
          },
          output,
          isConcurrencySafe: () => false,
          async execute(args, exec) {
            const resolved = await targetFor(args, exec, 'write')
            const scope = resolved.scope
            const listed = await hostHandle.list(scope)
            const candidates = args?.topic ? listed.memories.filter(m => inTopic(m, args.topic)) : listed.memories
            const existing = findEntry(candidates, args?.entry)
            if (!existing) throw toolError(`Nothing in ${scope.label} matches "${String(args?.entry ?? '').trim()}".`, 'memory/no-match')
            const removed = await hostHandle.delete(scope, existing.file, {
              archive: true,
              source: 'bot_forget',
              sessionId: resolved.sessionId,
              turn: turnOf(resolved.sessionId),
            })
            if (!removed) throw toolError('That entry changed or was already removed.', 'memory/no-match')
            return `Removed from ${scope.label}: ${existing.content.trim()}. The change log keeps a copy.`
          },
        }),
        defineTool({
          name: 'bot_recall',
          description: 'Search saved memory or read a topic, including entries saved after this conversation began.',
          parameters: {
            query: { type: 'string', description: 'Words to look for, separated by spaces.' },
            topic: { type: 'string', description: 'Optional subject to read.' },
            scope: { type: 'string', description: 'Optional own, group, team, or another Bot scope.' },
          },
          output,
          isConcurrencySafe: () => true,
          async execute(args, exec) {
            const resolved = await targetFor(args, exec, 'read')
            const scopes = resolved.scopes ?? [resolved.scope]
            if (scopes.some(scope => scope.kind === 'group')) await rt.loadSecrets?.()
            const query = String(args?.query ?? '').trim()
            const topic = String(args?.topic ?? '').trim()
            const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))]
            const loaded = []
            for (const scope of scopes) {
              const listed = await hostHandle.list(scope)
              loaded.push({ scope, listed })
            }
            const labels = loaded.map(item => item.listed.label).join(', ')
            if (topic) {
              const found = loaded.flatMap(({ scope, listed }) =>
                listed.memories.filter(m => inTopic(m, topic)).map(m => ({ scope, memory: m })),
              )
              if (found.length === 0) return `No topic [[${topic}]] in ${labels}.`
              return `Topic [[${topic}]] in ${labels}:\n${found.map(({ scope, memory }) => `[${scope.label}] ${memory.content.trim()}`).join('\n\n')}`
            }
            if (query) {
              const hits = []
              for (const { scope, listed } of loaded) {
                for (const memory of listed.memories) {
                  const haystack = `${memory.name}\n${memory.description}\n${memory.content}`.toLowerCase()
                  const count = terms.filter(term => haystack.includes(term)).length
                  if (count > 0) hits.push({ scope, memory, count })
                }
              }
              if (hits.length === 0) return `Nothing in ${labels} mentions "${query}".`
              hits.sort((a, b) => b.count - a.count || (Date.parse(b.memory.modified) || 0) - (Date.parse(a.memory.modified) || 0))
              return `Entries matching "${query}" in ${labels}:\n${hits.map(({ scope, memory }) => `[${scope.label}] ${memory.content.trim()}`).join('\n\n')}`
            }
            const entries = loaded.flatMap(({ scope, listed }) => listed.memories.map(memory => ({ scope, memory })))
            if (entries.length === 0) return `No memory entries saved in ${labels}.`
            return entries.map(({ scope, memory }) => `[${scope.label}] ${memory.content.trim()}`).join('\n\n')
          },
        }),
      ]
    }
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
      for (const off of subscriptions) off?.()
      try { handle.dispose() } catch (error) { rt.warn?.('Memory engine dispose failed: %s', error.message) }
      for (const def of exposedTools) rt.removeTeamTool?.(def.name)
      for (const def of rt.builtinMemoryTools ?? []) rt.addTeamTool?.(def)
    }
    for (const name of ['bot_remember', 'bot_forget', 'bot_recall']) {
      rt.removeTeamTool?.(name)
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

      const epoch = contextRuntime.epochOf(sessionId)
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

      // If a host/CLI replay dropped the resident memory snapshot for this epoch,
      // force invalidation so `prepareTurn` re-emits it cleanly.
      const hasResident =
        decision.messages.some(m => isCommittedSnapshot(m, epoch, residentKind)) ||
        historyOf().some(m => isCommittedSnapshot(m, epoch, residentKind))
      if (!hasResident) {
        hostHandle.invalidateSession(sessionId)
      }

      const said = decision.messages.findLast(isRecallTrigger)
      const triggerKey = `${epoch}:${said?.id ?? (said ? textOf(said.content).slice(0, 80) : '')}`
      const isStepOne = step !== undefined ? step === 1 : lastPrepared.get(sessionId) !== triggerKey
      if (!isStepOne && hasResident) {
        return roomId !== undefined
          ? { ...decision, messages: decision.messages.map(m => rt.projectGroupMemoryMessage(sessionId, m)) }
          : decision
      }

      const userText = said ? extractRecallQuery(said, { group: member }) : ''
      const prepared = await hostHandle.prepareTurn({
        sessionId,
        session: agent.session,
        turn: effectiveTurn,
        epoch,
        userText,
        modelSelection,
        signal,
      })
      lastPrepared.set(sessionId, triggerKey)
      if (!prepared) return decision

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

    rt.externalMemoryBridge = {
      engineId: candidate.engineId,
      handle,
      systemPromptText(context) {
        const sessionId = context?.agent?.id
        if (sessionId === undefined || isWorkerSession(sessionId) || !rt.botOf(rt.selfOf(sessionId))) return ''
        return handle.getPromptGuidance({
          toolNames: ['memory_list', 'memory_read', 'memory_write', 'memory_delete'],
          historyToolName: 'read_own_chat',
        })
      },
      invalidateSession(sessionId) {
        lastPrepared.delete(sessionId)
        handle.invalidateSession(sessionId)
      },
      freshMemoryView(sessionId) {
        if (!sessionId || isWorkerSession(sessionId)) return undefined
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
        if (!sessionId || isWorkerSession(sessionId) || !rt.isBotSession?.(sessionId)) return null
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
