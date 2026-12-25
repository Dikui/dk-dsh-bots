// Thin versioned Cordis service facade (`dkBots`) exposing pure Bot interaction
// primitives on top of `rt`. Carries zero HTTP server, auth, push, or UI code so
// optional consumers stay decoupled.
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { openTurnAt } from './aside.js'
import { dispatchExternalQuestionAnswer } from './coordination-db.js'
import { createBotPluginLayer } from './bot-plugins.js'
import { inspectBotDshCapabilities, MAIN_GOVERNANCE_TOOLS, NORMAL_GOVERNANCE_TOOLS, normalizeDshAccess, validateDshAccessInput } from './bot-access-policy.js'
import { effectiveGrantIds, pendingLegacyGrantIds } from './grant-records.js'
import { HANDOFF_ACK, HISTORY_TIMEOUT_MS, shouldHideSilentText, SOURCE_KIND } from './constants.js'
import { isUnreadableHistoryPartError } from './media.js'
import { textOf } from './text.js'
import {
  CHARACTERS,
  CHARACTER_COLORS,
  DEFAULT_COLORS,
  DEFAULT_SHAPES,
  FALLBACK_SHAPE,
  PICKER_SHAPES,
  SHAPE_ALIASES,
} from '../shared/characters.js'
import { GRADIENTS, INKS } from '../shared/inks.js'
import { BUILT_IN_THEMES } from '../shared/theme-palette.js'

const MAX_MESSAGE_LIMIT = 100
const DEFAULT_MESSAGE_LIMIT = 30
const SCAN_PAGE_SIZE = 100
const BACKWARD_SCAN_MAX_PAGES = 20
const FORWARD_SCAN_MAX_PAGES = 30
const PREVIEW_MAX_LEN = 120
const COMPLETED_TURN_KINDS = new Set(['completed', 'yielded', 'max-tokens'])
const STOPPED_TURN_KINDS = new Set(['aborted', 'cancelled', 'stopped'])
const BOT_TRIGGER_ROLES = new Set(['reply', 'report', 'task-report', 'ask_back', 'answer', 'request', 'kickoff'])

export const UI_KIT = Object.freeze({
  themes: BUILT_IN_THEMES,
  inks: INKS,
  gradients: GRADIENTS,
  shapes: Object.fromEntries(
    Object.entries(CHARACTERS).map(([id, def]) => [
      id,
      {
        label: def.label ?? id,
        body: def.body,
        paints: Array.isArray(def.paints) ? def.paints : [],
        eyes: def.eyes,
        nonzero: id.startsWith('dk-'),
      },
    ]),
  ),
  aliases: SHAPE_ALIASES,
  pickerShapes: PICKER_SHAPES,
  characterColors: CHARACTER_COLORS,
  defaults: { shapes: DEFAULT_SHAPES, colors: DEFAULT_COLORS, fallbackShape: FALLBACK_SHAPE },
})

export function buildUiKit() {
  return UI_KIT
}

function backendError(message, code = 'bot/invalid', status) {
  return Object.assign(new Error(message), { code, ...(Number.isInteger(status) ? { status } : {}) })
}

function clipPreview(text) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length <= PREVIEW_MAX_LEN) return flat
  return `${flat.slice(0, PREVIEW_MAX_LEN)}…`
}

function botDeniesAllTools(bot) {
  return normalizeDshAccess(bot?.dshAccess).deny.includes('*')
}

// A local-agent model runs its own CLI tools outside the DSH tool policy that
// enforces dshAccess. Refuse to put such a model on a Bot whose access is
// restricted that way: it would bypass deny: ['*'].
function isLocalAgentModel(rt, ref) {
  if (typeof ref !== 'string' || ref === '') return false
  try {
    if (rt.isLocalAgentRef?.(ref) === true) return true
  } catch { /* fall through to the other local-agent checks */ }
  try {
    if (rt.localAgentBadge?.(ref) !== undefined) return true
  } catch { /* fall through */ }
  // Local-agent routes live under `local-`; the API uses this prefix even when
  // the host exposes only the inert legacy local-agent stubs.
  const direct = ref.startsWith('dk-bots:') ? ref.slice('dk-bots:'.length) : ref
  const provider = direct.split('/')[0]
  if (provider.startsWith('local-')) return true
  try {
    return rt.isLocalAgentRoute?.(provider) === true
  } catch {
    return false
  }
}

export function encodeMessageCursor(sessionId, seq) {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  const normalizedSeq = Number.isInteger(seq) && seq >= -1 ? seq : -1
  return Buffer.from(JSON.stringify({ s: sessionId, q: normalizedSeq }), 'utf8').toString('base64url')
}

export function decodeMessageCursor(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  try {
    const parsed = JSON.parse(Buffer.from(raw.trim(), 'base64url').toString('utf8'))
    if (
      parsed === null
      || typeof parsed !== 'object'
      || typeof parsed.s !== 'string'
      || parsed.s === ''
      || !Number.isInteger(parsed.q)
      || parsed.q < -1
    ) {
      return null
    }
    return { sessionId: parsed.s, afterSeq: parsed.q }
  } catch {
    return null
  }
}

export function encodeOlderCursor(sessionId, beforeSeq = null) {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  if (beforeSeq === null || beforeSeq === undefined) {
    return Buffer.from(JSON.stringify({ d: 'b', s: sessionId }), 'utf8').toString('base64url')
  }
  if (!Number.isInteger(beforeSeq) || beforeSeq < 0) return null
  return Buffer.from(JSON.stringify({ d: 'b', s: sessionId, b: beforeSeq }), 'utf8').toString('base64url')
}

export function decodeOlderCursor(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  try {
    const parsed = JSON.parse(Buffer.from(raw.trim(), 'base64url').toString('utf8'))
    if (
      parsed === null
      || typeof parsed !== 'object'
      || parsed.d !== 'b'
      || typeof parsed.s !== 'string'
      || parsed.s === ''
    ) {
      return null
    }
    if (parsed.b !== undefined && (!Number.isInteger(parsed.b) || parsed.b < 0)) {
      return null
    }
    return { sessionId: parsed.s, beforeSeq: parsed.b ?? null }
  } catch {
    return null
  }
}

function extractVisibleText(content, botTriggered) {
  const blocks = Array.isArray(content) ? content : []
  const text = blocks
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .filter(part => part.trim() !== '' && !shouldHideSilentText(part, botTriggered))
    .join('\n')
    .trim()
  return text === HANDOFF_ACK ? '' : text
}

function isBotChatSession(rt, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  if (rt.taskOwners?.has?.(sessionId) || rt.groupOwners?.has?.(sessionId)) return undefined
  return rt.chatOwners?.get?.(sessionId)
}

function normalizePartItems(partSessionId, rawItems, { includeQuestions = false } = {}) {
  const list = Array.isArray(rawItems) ? rawItems : []
  const counts = new Map()
  const out = []
  for (const item of list) {
    if (!item || (item.kind !== 'user' && item.kind !== 'bot' && !(includeQuestions && item.kind === 'question'))) continue
    const text = typeof item.text === 'string' ? item.text : ''
    const seq = Number.isInteger(item.seq) ? item.seq : null
    const turn = Number.isInteger(item.turn) ? item.turn : null
    const time = Number.isFinite(item.time) ? item.time : null
    let id
    if (item.id !== undefined && item.id !== null && String(item.id) !== '') {
      id = String(item.id)
    } else if (seq !== null) {
      const key = `${item.kind}:${seq}`
      const occ = counts.get(key) ?? 0
      counts.set(key, occ + 1)
      id = occ === 0 ? `${partSessionId}:${item.kind}:${seq}` : `${partSessionId}:${item.kind}:${seq}:${occ}`
    }
    const imageCount = Number.isInteger(item.images) && item.images > 0
      ? item.images
      : Array.isArray(item.imageRefs) && item.imageRefs.length > 0
        ? item.imageRefs.length
        : 0
    const detail = item.kind === 'question' && typeof item.detail === 'string' && item.detail.trim() !== ''
      ? item.detail.trim()
      : undefined
    const options = item.kind === 'question' && Array.isArray(item.options)
      ? item.options
          .filter(opt => opt && typeof opt.label === 'string' && opt.label.trim() !== '')
          .map(opt => ({
            label: opt.label.trim(),
            ...(typeof opt.description === 'string' && opt.description.trim() !== ''
              ? { description: opt.description.trim() }
              : {}),
          }))
      : []
    out.push({
      ...(id !== undefined ? { id } : {}),
      sessionId: partSessionId,
      kind: item.kind,
      seq,
      turn,
      text,
      time,
      ...(imageCount > 0 ? { imageCount } : {}),
      ...(detail !== undefined ? { detail } : {}),
      ...(options.length > 0 ? { options } : {}),
      ...(item.kind === 'question' && typeof item.callId === 'string' && item.callId !== '' ? { callId: item.callId } : {}),
      ...(item.kind === 'user' && (item.answeredBy === 'desktop' || item.answeredBy === 'external') ? { answeredBy: item.answeredBy } : {}),
      ...(typeof item.requestId === 'string' && item.requestId !== '' ? { requestId: item.requestId } : {}),
    })
  }
  return out
}

function summarizeToolArgs(rawArgs) {
  let obj = rawArgs
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim()
    if (!trimmed) return ''
    try { obj = JSON.parse(trimmed) } catch { return trimmed.replace(/\s+/g, ' ').slice(0, 120) }
  }
  if (!obj || typeof obj !== 'object') return ''
  for (const key of ['goal', 'title', 'name', 'command', 'path', 'query', 'q', 'bot', 'callee', 'calleeBotId']) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim() !== '') return val.trim().replace(/\s+/g, ' ').slice(0, 120)
  }
  if (obj.patch && typeof obj.patch === 'object' && typeof obj.patch.name === 'string' && obj.patch.name.trim() !== '') {
    return obj.patch.name.trim().replace(/\s+/g, ' ').slice(0, 120)
  }
  for (const key of ['library', 'op']) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim() !== '') return val.trim().replace(/\s+/g, ' ').slice(0, 120)
  }
  return ''
}

function extractToolItemsWithMeta(partSessionId, rawEvents) {
  const list = Array.isArray(rawEvents) ? rawEvents : []
  const byCallId = new Map()
  const resultSeqById = new Map()
  const out = []
  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue
    const data = ev.data ?? {}
    if (ev.type === 'tool/call') {
      const toolName = String(data.name ?? data.toolName ?? '').trim()
      if (!toolName || toolName === 'ask_user') continue
      const callId = typeof data.callId === 'string' && data.callId !== '' ? data.callId : undefined
      const seq = Number.isInteger(ev.seq) ? ev.seq : null
      const turn = Number.isInteger(data.turn) ? data.turn : null
      const time = Number.isFinite(ev.time) ? ev.time : null
      const entry = {
        id: callId ? `${partSessionId}:tool:${callId}` : `${partSessionId}:tool:${seq ?? out.length}`,
        sessionId: partSessionId,
        kind: 'tool',
        seq,
        turn,
        time,
        toolName,
        summary: summarizeToolArgs(data.arguments ?? data.input),
        status: 'running',
        text: '',
      }
      out.push(entry)
      if (callId) byCallId.set(callId, entry)
    } else if (ev.type === 'tool/result') {
      const message = data.message ?? data.result ?? data
      const callId = message.toolCallId ?? message.source?.callId ?? data.callId
      const target = callId ? byCallId.get(callId) : undefined
      if (!target) continue
      const err = message.error ?? data.error
      target.status = message.isError || data.isError || data.ok === false || err != null ? 'failed' : 'done'
      if (Number.isInteger(ev.seq)) resultSeqById.set(target.id, ev.seq)
    }
  }
  return { items: out, resultSeqById }
}

function mergeWithToolItems(items, partSessionId, rawEvents, includeTools, minAfterSeq = null) {
  if (!includeTools) return { items, maxResultSeq: null }
  const sortedEvents = [...(Array.isArray(rawEvents) ? rawEvents : [])].sort((a, b) => (a?.seq ?? 0) - (b?.seq ?? 0))
  const { items: allTools, resultSeqById } = extractToolItemsWithMeta(partSessionId, sortedEvents)
  const tools = Number.isInteger(minAfterSeq)
    ? allTools.filter(tool => (Number.isInteger(tool.seq) && tool.seq > minAfterSeq)
      || (Number.isInteger(resultSeqById.get(tool.id)) && resultSeqById.get(tool.id) > minAfterSeq))
    : allTools
  if (tools.length === 0) return { items, maxResultSeq: null }
  let maxResultSeq = null
  for (const tool of tools) {
    const rSeq = resultSeqById.get(tool.id)
    if (Number.isInteger(rSeq) && (maxResultSeq === null || rSeq > maxResultSeq)) maxResultSeq = rSeq
  }
  const merged = [...items, ...tools].sort((a, b) => {
    const sa = Number.isInteger(a.seq) ? a.seq : Number.MAX_SAFE_INTEGER
    const sb = Number.isInteger(b.seq) ? b.seq : Number.MAX_SAFE_INTEGER
    if (sa !== sb) return sa - sb
    return (a.time ?? 0) - (b.time ?? 0)
  })
  return { items: merged, maxResultSeq }
}

function makePartDivider(part) {
  return {
    id: `divider:${part.sessionId}`,
    kind: 'divider',
    sessionId: part.sessionId,
    seq: null,
    turn: null,
    text: '已开启新对话段',
    time: Number.isFinite(part.startedAt) ? part.startedAt : null,
  }
}

function sanitizeBotView(rt, bot, previewCache, lastSeqCache, lastTimeCache) {
  const sessionId = rt.chatOf?.(bot.id) ?? null
  const work = rt.workView?.()?.[bot.id]
  const liveAgent = sessionId ? rt.ctx?.get?.('agents')?.get?.(sessionId) ?? rt.ctx?.sessions?.get?.(sessionId) : undefined
  const rawSeq = liveAgent?.session?.seq ?? liveAgent?.seq
  const liveLastSeq = Number.isInteger(rawSeq) && rawSeq >= 0 ? rawSeq - 1 : undefined
  const cachedSeq = lastSeqCache.get(bot.id)
  const seq = liveLastSeq ?? cachedSeq ?? -1
  const isMain = Boolean(Array.isArray(rt.state?.mainBotIds) && rt.state.mainBotIds.includes(bot.id))
  const capabilities = Array.isArray(bot.capabilities)
    ? bot.capabilities.filter(c => typeof c === 'string' && c.trim() !== '').map(c => c.trim().slice(0, 64)).slice(0, 12)
    : []
  const model = typeof bot.model === 'string' ? bot.model.split('/').pop().slice(0, 64) : ''
  return {
    id: bot.id,
    name: bot.name,
    role: typeof bot.role === 'string' ? bot.role : '',
    color: typeof bot.color === 'string' ? bot.color : null,
    avatarShape: typeof bot.avatar?.shape === 'string' ? bot.avatar.shape : null,
    isMain,
    externalAccess: bot.externalAccess === true,
    pinned: bot.pinned === true,
    hidden: bot.hidden === true,
    capabilities,
    model,
    running: Boolean(work) || rt.live?.get?.(sessionId)?.turn !== undefined,
    lastPreview: previewCache.get(bot.id) ?? '',
    lastTime: lastTimeCache?.get?.(bot.id) ?? null,
    cursor: sessionId ? encodeMessageCursor(sessionId, seq) : null,
  }
}

export function createRtBackend(rt) {
  const { ctx } = rt
  const listeners = new Set()
  const leaseListeners = new Set()
  const activeTurns = new Map()
  const previewCache = new Map()
  const lastSeqCache = new Map()
  const lastTimeCache = new Map()

  const emit = (event) => {
    for (const listener of listeners) {
      try { listener(event) } catch (error) { rt.warn?.('ds-bot: bots-service listener failed: %s', error?.message ?? error) }
    }
  }

  const getWriteLease = () => {
    if (typeof rt.teamWriteLease === 'function') {
      const lease = rt.teamWriteLease()
      if (lease && typeof lease === 'object') return lease
    }
    const reason = rt.readOnly?.()
    return {
      access: reason === undefined ? 'unlocked' : 'readonly',
      epoch: 0,
      serial: 0,
      reason: reason ?? null,
    }
  }

  const assertWriteLease = (lease, context = 'dkBots') => {
    if (typeof rt.assertTeamWriteLease === 'function') {
      return rt.assertTeamWriteLease(lease, context)
    }
    const current = getWriteLease()
    if (current.access !== 'locked' || lease?.access !== 'locked') {
      throw backendError(`Write lease unavailable (${context})`, 'ELOCKLOST', 503)
    }
    if (lease.epoch !== current.epoch || lease.serial !== current.serial) {
      throw backendError(`Write lease changed (${context})`, 'ELOCKLOST', 503)
    }
    return current
  }

  const getHostState = () => {
    const reason = rt.readOnly?.()
    const lease = getWriteLease()
    return {
      writable: reason === undefined,
      readOnlyReason: reason ?? null,
      revision: Number.isInteger(rt.state?.revision) ? rt.state.revision : 0,
      access: lease.access,
      epoch: lease.epoch ?? 0,
      serial: lease.serial ?? 0,
    }
  }

  let lastHostState = getHostState()
  const notifyLeaseIfChanged = () => {
    const next = getHostState()
    if (
      next.writable === lastHostState.writable
      && next.readOnlyReason === lastHostState.readOnlyReason
      && next.access === lastHostState.access
      && next.epoch === lastHostState.epoch
      && next.serial === lastHostState.serial
    ) {
      return
    }
    lastHostState = next
    for (const listener of leaseListeners) {
      try { listener(next) } catch (error) { rt.warn?.('ds-bot: bots-service lease listener failed: %s', error?.message ?? error) }
    }
  }

  const trackRequestId = (tracker, source) => {
    if (!tracker || !source || typeof source !== 'object') return
    if (typeof source.rpcId === 'string' && source.rpcId.trim() !== '') tracker.requestIds.add(source.rpcId.trim())
    if (typeof source.idempotencyKey === 'string' && source.idempotencyKey.trim() !== '') tracker.requestIds.add(source.idempotencyKey.trim())
  }

  const offSessionEvent = ctx.on?.('session/event', (session, event) => {
    const sessionId = session?.id
    const botId = isBotChatSession(rt, sessionId)
    if (botId === undefined || !event || typeof event !== 'object') return

    if (Number.isInteger(event.seq)) {
      const prev = lastSeqCache.get(botId)
      if (prev === undefined || event.seq > prev) lastSeqCache.set(botId, event.seq)
    }

    const type = event.type
    if (type === 'turn/start') {
      const liveInfo = rt.live?.get?.(sessionId)?.info
      const botTriggered = liveInfo?.kind === SOURCE_KIND
        && liveInfo.audience !== 'user'
        && rt.live?.get?.(sessionId)?.userInput !== true
        && BOT_TRIGGER_ROLES.has(liveInfo.role)
      const tracker = {
        turn: Number.isInteger(event.data?.turn) ? event.data.turn : null,
        requestIds: new Set(),
        texts: [],
        botTriggered,
      }
      activeTurns.set(sessionId, tracker)
      emit({
        type: 'turn.started',
        botId,
        sessionId,
        turn: tracker.turn,
        requestIds: [],
        seq: Number.isInteger(event.seq) ? event.seq : null,
        at: Date.now(),
      })
      return
    }

    if (type === 'user/message') {
      let tracker = activeTurns.get(sessionId)
      if (!tracker) {
        tracker = {
          turn: Number.isInteger(event.data?.turn) ? event.data.turn : null,
          requestIds: new Set(),
          texts: [],
          botTriggered: false,
        }
        activeTurns.set(sessionId, tracker)
      }
      trackRequestId(tracker, event.data?.source)
      const userText = textOf(event.data?.content)
      if (userText.trim() !== '' && event.data?.source?.kind === 'user') {
        previewCache.set(botId, clipPreview(userText))
        lastTimeCache.set(botId, Date.now())
      }
      return
    }

    if (type === 'assistant/message') {
      const tracker = activeTurns.get(sessionId)
      const text = extractVisibleText(event.data?.message?.content, tracker?.botTriggered === true)
      if (text !== '') {
        if (tracker) tracker.texts.push(text)
        previewCache.set(botId, clipPreview(text))
        lastTimeCache.set(botId, Date.now())
      }
      return
    }

    if (type === 'turn/end') {
      const tracker = activeTurns.get(sessionId)
      activeTurns.delete(sessionId)
      const reason = event.data?.reason
      const kind = typeof reason?.kind === 'string' ? reason.kind : 'completed'
      const eventType = COMPLETED_TURN_KINDS.has(kind)
        ? 'turn.completed'
        : STOPPED_TURN_KINDS.has(kind)
          ? 'turn.stopped'
          : 'turn.failed'
      const reply = (tracker?.texts ?? []).join('\n\n').trim()
      emit({
        type: eventType,
        botId,
        sessionId,
        turn: Number.isInteger(event.data?.turn) ? event.data.turn : (tracker?.turn ?? null),
        requestIds: tracker ? [...tracker.requestIds] : [],
        reply,
        seq: Number.isInteger(event.seq) ? event.seq : null,
        at: Date.now(),
        ...(eventType === 'turn.failed'
          ? {
            error: {
              code: typeof reason?.code === 'string' ? reason.code : kind,
              message: typeof reason?.message === 'string' ? reason.message : 'Turn failed',
            },
          }
          : {}),
      })
    }
  })

  const offSaved = rt.onSaved?.(() => { notifyLeaseIfChanged() })
  const offAdopted = rt.onAdopted?.(() => { notifyLeaseIfChanged() })
  const offWriteLease = rt.onWriteLeaseChanged?.(() => { notifyLeaseIfChanged() })
  const offBotDelete = rt.onBotDelete?.((botId) => {
    const clean = String(botId ?? '').trim()
    if (clean) emit({ type: 'bot.deleted', botId: clean })
  })
  const offExternalRunChanged = rt.onExternalRunChanged?.((snapshot) => {
    if (snapshot && typeof snapshot === 'object') {
      emit({
        type: 'external.run.changed',
        ...snapshot,
        snapshot,
      })
    }
  })

  const ensureLoaded = async () => {
    await rt.load()
    notifyLeaseIfChanged()
    return getHostState()
  }

  const acquireWriteLease = async () => {
    await ensureLoaded()
    return getWriteLease()
  }

  const requireExternalEligibleBot = (botId) => {
    const id = String(botId ?? '')
    const bot = rt.botOf?.(id)
    if (!bot) throw backendError('Unknown Bot', 'bot/not-found', 404)
    const isMain = rt.isMain?.(id) === true || (Array.isArray(rt.state?.mainBotIds) && rt.state.mainBotIds.includes(id))
    if (isMain) throw backendError('Main Bots cannot be accessed externally', 'bot/refused', 403)
    if (bot.externalAccess !== true) throw backendError('External access is disabled for this Bot', 'bot/refused', 403)
    return bot
  }

  const requireWritableForExternal = (lease, context) => {
    const reason = rt.readOnly?.()
    if (reason !== undefined) throw backendError(reason, 'bot/read-only', 503)
    if (lease !== undefined) {
      assertWriteLease(lease, context)
    } else if (typeof rt.teamWriteLease === 'function') {
      const current = getWriteLease()
      if (current.access !== 'locked') {
        throw backendError(`Write lease unavailable (${context})`, 'ELOCKLOST', 503)
      }
    }
  }

  const externalStore = () => {
    const st = rt.state
    if (!st || typeof st !== 'object') {
      throw backendError('Host state unavailable', 'bot/unavailable', 503)
    }
    if (!st.externalSessions || typeof st.externalSessions !== 'object' || Array.isArray(st.externalSessions)) {
      st.externalSessions = {}
    }
    return st.externalSessions
  }

  const publicThreadView = entry => ({
    threadId: entry.threadId,
    botId: entry.botId,
    callerId: entry.callerId,
    threadKey: entry.threadKey,
    role: entry.role ?? 'root',
    rootWorkId: entry.rootWorkId ?? null,
    sessionId: entry.sessionId ?? null,
    sessionEpoch: entry.sessionEpoch ?? 0,
    logicalAddress: rt.externalAddress?.(entry.threadId) ?? `ext:${entry.threadId}`,
    createdAt: entry.createdAt ?? 0,
    updatedAt: entry.updatedAt ?? 0,
    ...(entry.archivedAt !== undefined ? { archivedAt: entry.archivedAt } : {}),
  })

  async function ensureExternalThread({ threadId, botId, callerId, threadKey = 'default', lease } = {}) {
    await ensureLoaded()
    requireWritableForExternal(lease, 'ensureExternalThread')
    const bot = requireExternalEligibleBot(botId)
    const cleanCallerId = String(callerId ?? '').trim()
    const cleanKey = String(threadKey ?? 'default').trim() || 'default'
    if (cleanCallerId === '') throw backendError('callerId is required', 'bot/invalid', 400)
    const store = externalStore()
    if (typeof threadId === 'string' && threadId.trim() !== '') {
      const existing = store[threadId.trim()]
      if (existing) {
        if (existing.archivedAt != null) throw backendError('External thread is archived', 'bot/refused', 409)
        if (existing.botId !== bot.id || existing.callerId !== cleanCallerId) {
          throw backendError('External thread ownership mismatch', 'bot/refused', 403)
        }
        return publicThreadView(existing)
      }
    }
    const found = Object.values(store).find(entry =>
      entry
      && entry.archivedAt == null
      && (entry.role ?? 'root') === 'root'
      && entry.callerId === cleanCallerId
      && entry.botId === bot.id
      && entry.threadKey === cleanKey,
    )
    if (found) return publicThreadView(found)
    const newThreadId = (typeof threadId === 'string' && threadId.trim() !== '') ? threadId.trim() : `thr_${randomUUID()}`
    const sessionId = typeof rt.createSession === 'function'
      ? await rt.createSession(`${bot.name} (${cleanCallerId}:${cleanKey})`, { dir: bot.workDir })
      : `ext_ses_${randomUUID()}`
    const now = Date.now()
    const entry = {
      threadId: newThreadId,
      botId: bot.id,
      callerId: cleanCallerId,
      threadKey: cleanKey,
      role: 'root',
      rootWorkId: null,
      sessionId,
      sessionEpoch: 1,
      segments: [],
      createdAt: now,
      updatedAt: now,
    }
    store[newThreadId] = entry
    rt.externalOwners?.set?.(sessionId, {
      threadId: newThreadId,
      botId: bot.id,
      callerId: cleanCallerId,
      threadKey: cleanKey,
      role: 'root',
      rootWorkId: null,
      sessionEpoch: 1,
      createdAt: now,
    })
    await rt.save?.()
    return publicThreadView(entry)
  }

  async function listExternalThreads({ callerId, botId, includeArchived = false } = {}) {
    await ensureLoaded()
    const store = externalStore()
    return Object.values(store)
      .filter(entry => entry && (entry.role ?? 'root') === 'root')
      .filter(entry => includeArchived || entry.archivedAt == null)
      .filter(entry => callerId === undefined || entry.callerId === callerId)
      .filter(entry => botId === undefined || entry.botId === botId)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .map(publicThreadView)
  }

  async function archiveExternalThread(threadId, { lease } = {}) {
    await ensureLoaded()
    requireWritableForExternal(lease, 'archiveExternalThread')
    const id = String(threadId ?? '').trim()
    const store = externalStore()
    const entry = store[id]
    if (!entry) throw backendError('External thread not found', 'bot/not-found', 404)
    if (entry.archivedAt != null) return { ok: true, threadId: id, archivedAt: entry.archivedAt }
    const activeRoot = entry.rootWorkId && rt.coordDb?.getWork?.(entry.rootWorkId)
    if (activeRoot && !['done', 'failed', 'stopped'].includes(activeRoot.status) && typeof rt.cancelExternalRun === 'function') {
      await rt.cancelExternalRun({
        runId: activeRoot.externalRunId ?? activeRoot.external_run_id,
        rootWorkId: entry.rootWorkId,
        reason: 'External thread archived.',
      })
    }
    const archivedAt = Date.now()
    entry.archivedAt = archivedAt
    entry.updatedAt = archivedAt
    if (entry.sessionId) {
      rt.externalOwners?.delete?.(entry.sessionId)
      rt.externalPastOwners?.set?.(entry.sessionId, {
        threadId: id,
        botId: entry.botId,
        role: entry.role ?? 'root',
        rootWorkId: entry.rootWorkId ?? null,
      })
    }
    await rt.save?.()
    if (typeof rt.ctx?.workspaceRegistry?.archiveSession === 'function') {
      const sids = [...new Set([
        entry.sessionId,
        ...(Array.isArray(entry.segments) ? entry.segments.map(seg => seg?.sessionId) : []),
      ].filter(sid => typeof sid === 'string' && sid !== ''))]
      for (const sid of sids) {
        try {
          await rt.ctx.workspaceRegistry.archiveSession(sid, { stopActivity: true })
        } catch (error) {
          if (error?.name !== 'WorkspaceUnknownSessionError') {
            rt.warn?.('ds-bot: archiving external session %s failed: %s', sid, error?.message ?? error)
          }
        }
      }
    }
    return { ok: true, threadId: id, archivedAt }
  }

  async function sendExternalMessage({ runId, rootWorkId, threadId, botId, callerId, requestId, text = '', images = [], mode = 'queue', lease } = {}) {
    await ensureLoaded()
    requireWritableForExternal(lease, 'sendExternalMessage')
    const bot = requireExternalEligibleBot(botId)
    const cleanRunId = String(runId ?? '').trim()
    const cleanRootWorkId = String(rootWorkId ?? '').trim() || `w_ext_${cleanRunId}`
    const cleanThreadId = String(threadId ?? '').trim()
    const cleanCallerId = String(callerId ?? '').trim()
    const cleanRequestId = String(requestId ?? '').trim() || cleanRunId
    if (!cleanRunId || !cleanThreadId || !cleanCallerId) {
      throw backendError('runId, threadId, and callerId are required', 'bot/invalid', 400)
    }
    const entry = externalStore()[cleanThreadId]
    if (!entry || entry.archivedAt != null) throw backendError('External thread not found or archived', 'bot/not-found', 404)
    if (entry.botId !== bot.id || entry.callerId !== cleanCallerId) {
      throw backendError('External thread ownership mismatch', 'bot/refused', 403)
    }
    const db = rt.coordDb
    if (!db || db.readonly || db.isClosed?.() || typeof db.openExternalRootWork !== 'function') {
      throw backendError('Coordination database is unavailable', 'bot/unavailable', 503)
    }
    const logicalAddress = rt.externalAddress?.(cleanThreadId) ?? `ext:${cleanThreadId}`
    const opened = db.openExternalRootWork({
      runId: cleanRunId,
      rootWorkId: cleanRootWorkId,
      botId: bot.id,
      threadId: cleanThreadId,
      logicalAddress,
      sessionId: entry.sessionId,
      callerId: cleanCallerId,
      requestId: cleanRequestId,
      text: String(text ?? ''),
      images,
      mode: mode === 'steer' ? 'steer' : 'queue',
    })
    if (opened?.accepted === false || opened?.cancelled === true || opened?.tombstoned === true) {
      throw backendError('Run was cancelled before admission', 'bot/cancelled', 409)
    }
    entry.rootWorkId = cleanRootWorkId
    entry.updatedAt = Date.now()
    if (entry.sessionId && rt.externalOwners?.has?.(entry.sessionId)) {
      const owner = rt.externalOwners.get(entry.sessionId)
      if (owner) owner.rootWorkId = cleanRootWorkId
    }
    await rt.save?.()
    if (typeof rt.kickScheduler === 'function') {
      void Promise.resolve(rt.kickScheduler({ botId: bot.id, workId: cleanRootWorkId })).catch(() => {})
    }
    if (opened?.snapshot) rt.emitExternalRunChanged?.(opened.snapshot)
    return {
      ok: true,
      runId: cleanRunId,
      rootWorkId: cleanRootWorkId,
      threadId: cleanThreadId,
      sessionId: entry.sessionId ?? null,
      sessionEpoch: entry.sessionEpoch ?? 0,
      ...(opened && typeof opened === 'object' ? opened : {}),
    }
  }

  async function answerExternalQuestion({ runId, rootWorkId, waitId, version, callerId, answer, opId, payloadDigest, lease } = {}) {
    await ensureLoaded()
    requireWritableForExternal(lease, 'answerExternalQuestion')
    const db = rt.coordDb
    if (!db || db.readonly || db.isClosed?.() || typeof db.answerExternalQuestionWait !== 'function') {
      throw backendError('Coordination database is unavailable', 'bot/unavailable', 503)
    }
    const { res } = dispatchExternalQuestionAnswer(rt, db, { runId, rootWorkId, waitId, version, callerId, answer, opId, payloadDigest })
    return res
  }

  async function cancelExternalRun({ runId, rootWorkId, expectedSessionId, lease } = {}) {
    await ensureLoaded()
    requireWritableForExternal(lease, 'cancelExternalRun')
    if (typeof rt.cancelExternalRun === 'function') {
      return rt.cancelExternalRun({ runId, rootWorkId, expectedSessionId, reason: 'Cancelled by external caller.' })
    }
    const db = rt.coordDb
    if (db && !db.readonly && !db.isClosed?.() && typeof db.recordExternalCancelTombstone === 'function') {
      db.recordExternalCancelTombstone(runId, rootWorkId)
      return { ok: true, runId, rootWorkId, status: 'stopped', tombstoned: true }
    }
    throw backendError('External cancellation is unavailable', 'bot/unavailable', 503)
  }

  const getExternalRunSnapshots = (runIds) => {
    const db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!db || db.isClosed?.() || typeof db.getExternalRunSnapshots !== 'function') return []
    return db.getExternalRunSnapshots(Array.isArray(runIds) ? runIds : [])
  }

  const listExternalRunsUpdatedSince = (cursor) => {
    const db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!db || db.isClosed?.() || typeof db.listExternalRunsUpdatedSince !== 'function') {
      return { runs: [], cursor: cursor ?? null }
    }
    return db.listExternalRunsUpdatedSince(cursor)
  }

  const registerEdgeAdmin = (controller) => {
    rt.edgeAdminController = controller
    return () => {
      if (rt.edgeAdminController === controller) {
        rt.edgeAdminController = undefined
      }
    }
  }

  async function listBots() {
    await ensureLoaded()
    return Object.values(rt.state?.bots ?? {}).map(bot => sanitizeBotView(rt, bot, previewCache, lastSeqCache, lastTimeCache))
  }

  async function getBot(botId) {
    await ensureLoaded()
    const bot = rt.botOf?.(String(botId ?? ''))
    if (!bot) return null
    return sanitizeBotView(rt, bot, previewCache, lastSeqCache, lastTimeCache)
  }

  async function sendMessage({ botId, text = '', images = [], requestId, mode = 'queue' } = {}) {
    await ensureLoaded()
    const readOnly = rt.readOnly?.()
    if (readOnly !== undefined) throw backendError(readOnly, 'bot/read-only')
    const id = String(botId ?? '')
    const bot = rt.botOf?.(id)
    if (!bot) throw backendError('Unknown Bot', 'bot/not-found')
    const cleanText = typeof text === 'string' ? text.trim() : ''
    const imageBlocks = Array.isArray(images)
      ? images.map(img => ({
        type: 'image',
        mediaType: String(img.mediaType ?? ''),
        data: String(img.data ?? ''),
        ...(typeof img.name === 'string' && img.name !== '' ? { name: img.name } : {}),
      }))
      : []
    if (cleanText === '' && imageBlocks.length === 0) {
      throw backendError('Nothing to send', 'bot/invalid')
    }
    const reqId = typeof requestId === 'string' && requestId.trim() !== '' ? requestId.trim() : randomUUID()
    const normalizedMode = mode === 'steer' ? 'steer' : 'queue'
    const delivered = await rt.sendUser({
      sessionId: id,
      requestId: reqId,
      callerSupplied: requestId !== undefined,
      mode: normalizedMode,
      content: [
        ...(cleanText === '' ? [] : [{ type: 'text', text: cleanText }]),
        ...imageBlocks,
      ],
    })
    return {
      botId: id,
      sessionId: delivered?.sessionId ?? rt.chatOf?.(id) ?? null,
      requestId: delivered?.requestId ?? reqId,
      alreadyAdmitted: delivered?.alreadyAdmitted === true,
      durable: delivered?.durable === true,
    }
  }

  async function resolvePartBounds(part) {
    const agent = await (rt.resolveLiveAgent ?? rt.resolveAgent)?.(part.sessionId)?.catch?.(() => undefined)
    const liveSeq = agent?.session?.seq
    const liveThroughSeq = Number.isInteger(liveSeq) && liveSeq >= 0 ? liveSeq - 1 : undefined
    const boundThroughSeq = Number.isInteger(part.throughSeq) ? part.throughSeq : undefined
    const throughSeq = liveThroughSeq !== undefined && boundThroughSeq !== undefined
      ? Math.min(liveThroughSeq, boundThroughSeq)
      : (boundThroughSeq ?? liveThroughSeq)
    return { agent, liveThroughSeq, boundThroughSeq, throughSeq }
  }

  async function scanBackward({ botId, parts, startPartIndex, startBeforeSeq, limit, signal, externalView = false, includeQuestions = false, includeTools = false }) {
    const resultItems = []
    let collectedMsgCount = 0
    let pagesScanned = 0
    let curIndex = startPartIndex
    let curBeforeSeq = startBeforeSeq
    let olderCursor = null
    let headTipSeq = null
    let newestPartWithItems = null

    const prependPartItems = (items, part) => {
      if (items.length === 0) return
      if (newestPartWithItems !== null) {
        resultItems.unshift(makePartDivider(newestPartWithItems))
      }
      resultItems.unshift(...items)
      collectedMsgCount += items.length
      newestPartWithItems = part
    }

    while (curIndex >= 0 && collectedMsgCount < limit && pagesScanned < BACKWARD_SCAN_MAX_PAGES) {
      const curPart = parts[curIndex]
      const bounds = await resolvePartBounds(curPart)
      if (bounds.boundThroughSeq !== undefined && bounds.boundThroughSeq < 0) {
        curIndex -= 1
        curBeforeSeq = undefined
        continue
      }
      if (curIndex === parts.length - 1 && startBeforeSeq === undefined && headTipSeq === null) {
        headTipSeq = bounds.throughSeq ?? -1
      }
      if (curBeforeSeq === 0) {
        curIndex -= 1
        curBeforeSeq = undefined
        continue
      }

      const partEvents = []
      let partHasMore = false
      let committedPart = false
      let skippedUnreadable = false
      let done = false

      while (pagesScanned < BACKWARD_SCAN_MAX_PAGES) {
        let page
        try {
          page = await ctx.sessionController.page({
            address: { kind: 'session', sessionId: curPart.sessionId },
            ...(bounds.throughSeq !== undefined ? { throughSeq: bounds.throughSeq } : {}),
            ...(curBeforeSeq !== undefined ? { beforeSeq: curBeforeSeq } : {}),
            maxMessages: SCAN_PAGE_SIZE,
          }, signal)
        } catch (error) {
          if (curIndex < parts.length - 1 && isUnreadableHistoryPartError(error, signal, curPart.sessionId)) {
            rt.warn?.('ds-bot: skipping unreadable history part %s of %s: %s', curPart.sessionId, botId, error?.message ?? error)
            skippedUnreadable = true
            break
          }
          throw error
        }
        pagesScanned += 1
        const rawEvents = (page.records ?? [])
          .map(record => record.event)
          .filter(ev => ev && (bounds.boundThroughSeq === undefined || !Number.isInteger(ev.seq) || ev.seq <= bounds.boundThroughSeq))
        if (curIndex === parts.length - 1 && startBeforeSeq === undefined) {
          const lastRawSeq = rawEvents.at(-1)?.seq
          if (Number.isInteger(lastRawSeq) && lastRawSeq > (headTipSeq ?? -1)) headTipSeq = lastRawSeq
        }
        if (rawEvents.length === 0) {
          partHasMore = false
          break
        }
        partEvents.unshift(...rawEvents)
        const firstSeq = rawEvents[0]?.seq
        const canAdvance = page.hasMore === true
          && Number.isInteger(firstSeq)
          && firstSeq > 0
          && (curBeforeSeq === undefined || firstSeq < curBeforeSeq)
        partHasMore = canAdvance
        if (canAdvance) curBeforeSeq = firstSeq

        const seedTurn = openTurnAt(ctx.get?.('sessionProjections'), bounds.agent?.session, partEvents[0]?.seq)
        const { items: partItems } = mergeWithToolItems(
          normalizePartItems(
            curPart.sessionId,
            rt.displayItems?.(
              curPart.sessionId,
              partEvents,
              bounds.agent?.session,
              seedTurn,
              externalView ? { externalView: true, ...(includeQuestions ? { includeQuestions: true } : {}) } : undefined,
            ) ?? [],
            { includeQuestions },
          ),
          curPart.sessionId,
          partEvents,
          includeTools,
        )
        const remainingNeeded = limit - collectedMsgCount

        if (partItems.length >= remainingNeeded) {
          let sliceStart = partItems.length - remainingNeeded
          while (
            sliceStart > 0
            && Number.isInteger(partItems[sliceStart].seq)
            && partItems[sliceStart - 1].seq === partItems[sliceStart].seq
          ) {
            sliceStart -= 1
          }
          const chosen = partItems.slice(sliceStart)
          prependPartItems(chosen, curPart)
          if (sliceStart > 0) {
            const oldestSeq = chosen[0]?.seq
            if (Number.isInteger(oldestSeq) && oldestSeq > 0) {
              olderCursor = encodeOlderCursor(curPart.sessionId, oldestSeq)
            } else {
              olderCursor = curIndex > 0 ? encodeOlderCursor(parts[curIndex - 1].sessionId, null) : null
            }
          } else if (partHasMore && Number.isInteger(curBeforeSeq) && curBeforeSeq > 0) {
            olderCursor = encodeOlderCursor(curPart.sessionId, curBeforeSeq)
          } else {
            olderCursor = curIndex > 0 ? encodeOlderCursor(parts[curIndex - 1].sessionId, null) : null
          }
          committedPart = true
          done = true
          break
        }

        if (!partHasMore || pagesScanned >= BACKWARD_SCAN_MAX_PAGES) {
          prependPartItems(partItems, curPart)
          committedPart = true
          break
        }
      }

      if (!skippedUnreadable && !committedPart && partEvents.length > 0) {
        const seedTurn = openTurnAt(ctx.get?.('sessionProjections'), bounds.agent?.session, partEvents[0]?.seq)
        const { items: partItems } = mergeWithToolItems(
          normalizePartItems(
            curPart.sessionId,
            rt.displayItems?.(
              curPart.sessionId,
              partEvents,
              bounds.agent?.session,
              seedTurn,
              externalView ? { externalView: true, ...(includeQuestions ? { includeQuestions: true } : {}) } : undefined,
            ) ?? [],
            { includeQuestions },
          ),
          curPart.sessionId,
          partEvents,
          includeTools,
        )
        prependPartItems(partItems, curPart)
      }

      if (done) break

      if (skippedUnreadable) {
        curIndex -= 1
        curBeforeSeq = undefined
        if (pagesScanned >= BACKWARD_SCAN_MAX_PAGES && curIndex >= 0) {
          olderCursor = encodeOlderCursor(parts[curIndex].sessionId, null)
          break
        }
        continue
      }

      if (partHasMore) {
        olderCursor = Number.isInteger(curBeforeSeq) && curBeforeSeq > 0
          ? encodeOlderCursor(curPart.sessionId, curBeforeSeq)
          : (curIndex > 0 ? encodeOlderCursor(parts[curIndex - 1].sessionId, null) : null)
        break
      }

      curIndex -= 1
      curBeforeSeq = undefined
      if (pagesScanned >= BACKWARD_SCAN_MAX_PAGES && curIndex >= 0) {
        olderCursor = encodeOlderCursor(parts[curIndex].sessionId, null)
        break
      }
    }

    return { items: resultItems, olderCursor, headTipSeq }
  }

  async function listMessagesAfter(botId, options = {}) {
    await ensureLoaded()
    const id = String(botId ?? '')
    const bot = rt.botOf?.(id)
    if (!bot) throw backendError('Unknown Bot', 'bot/not-found', 404)

    const forwardRaw = typeof options.cursor === 'string' && options.cursor.trim() !== ''
      ? options.cursor
      : (typeof options.after === 'string' && options.after.trim() !== '' ? options.after : undefined)
    const beforeRaw = typeof options.before === 'string' && options.before.trim() !== ''
      ? options.before
      : undefined

    if (forwardRaw !== undefined && beforeRaw !== undefined) {
      throw backendError('Cannot combine after and before cursors', 'bot/invalid', 400)
    }

    const externalThreadId = typeof options.threadId === 'string' && options.threadId.trim() !== ''
      ? options.threadId.trim()
      : (() => {
          if (typeof options.sessionId !== 'string' || options.sessionId === '') return undefined
          const live = rt.externalOwners?.get?.(options.sessionId)
          if (live?.threadId) return live.threadId
          const past = rt.externalPastOwners?.get?.(options.sessionId)
          return past?.threadId
        })()
    const externalView = externalThreadId !== undefined
    const includeQuestions = externalView && options.includeQuestions === true
    const includeTools = externalView && options.includeTools === true
    let externalThread = null
    let parts
    if (externalThreadId !== undefined) {
      const thread = rt.state?.externalSessions?.[externalThreadId]
      if (!thread || thread.botId !== id) {
        throw backendError('External thread not found', 'bot/not-found', 404)
      }
      externalThread = thread
      const segs = Array.isArray(thread.segments) ? thread.segments : []
      const seen = new Set()
      parts = []
      for (let i = 0; i < segs.length; i += 1) {
        const seg = segs[i]
        if (!seg?.sessionId || seen.has(seg.sessionId)) continue
        seen.add(seg.sessionId)
        parts.push({ ...seg, number: parts.length + 1, startedAt: seg.startedAt ?? segs[i - 1]?.endedAt ?? thread.createdAt ?? 0 })
      }
      if (typeof thread.sessionId === 'string' && thread.sessionId !== '' && !seen.has(thread.sessionId)) {
        parts.push({ sessionId: thread.sessionId, number: parts.length + 1, startedAt: segs.at(-1)?.endedAt ?? thread.createdAt ?? 0 })
      }
    } else {
      parts = rt.partsOf?.(id) ?? []
    }
    const headPart = parts.at(-1)
    if (!headPart) {
      return {
        botId: id,
        sessionId: null,
        sessionChanged: false,
        items: [],
        cursor: null,
        hasMore: false,
        olderCursor: null,
        hasOlder: false,
        running: false,
      }
    }

    const limit = Number.isInteger(options.limit)
      ? Math.max(1, Math.min(MAX_MESSAGE_LIMIT, options.limit))
      : DEFAULT_MESSAGE_LIMIT
    const externalWork = externalView && externalThread?.rootWorkId && typeof rt.coordDb?.getWork === 'function'
      ? rt.coordDb.getWork(externalThread.rootWorkId)
      : null
    const running = rt.live?.get?.(headPart.sessionId)?.turn !== undefined
      || (externalView
        ? Boolean(externalWork && !['done', 'failed', 'stopped'].includes(externalWork.status))
        : Boolean(rt.workView?.()?.[id]))
    const signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS)

    // Mode B: Backward pagination (`before=<olderCursor>`)
    if (beforeRaw !== undefined) {
      const decodedBefore = decodeOlderCursor(beforeRaw)
      if (!decodedBefore) throw backendError('Invalid cursor', 'bot/invalid', 400)
      const headBounds = await resolvePartBounds(headPart)
      const headTip = headBounds.throughSeq !== undefined && headBounds.throughSeq >= 0
        ? headBounds.throughSeq
        : (!externalView ? (lastSeqCache.get(id) ?? -1) : -1)
      const headCursor = encodeMessageCursor(headPart.sessionId, headTip)
      const startPartIndex = parts.findIndex(part => part.sessionId === decodedBefore.sessionId)
      if (startPartIndex === -1) {
        return {
          botId: id,
          sessionId: headPart.sessionId,
          sessionChanged: false,
          items: [],
          cursor: headCursor,
          hasMore: false,
          olderCursor: null,
          hasOlder: false,
          running,
        }
      }
      const scanned = await scanBackward({
        botId: id,
        parts,
        startPartIndex,
        startBeforeSeq: decodedBefore.beforeSeq ?? undefined,
        limit,
        signal,
        externalView,
        includeQuestions,
        includeTools,
      })
      return {
        botId: id,
        sessionId: headPart.sessionId,
        sessionChanged: false,
        items: scanned.items,
        cursor: headCursor,
        hasMore: false,
        olderCursor: scanned.olderCursor,
        hasOlder: scanned.olderCursor !== null,
        running,
      }
    }

    // Mode A: Initial load (latest `limit` messages across parts)
    if (forwardRaw === undefined && !Number.isInteger(options.afterSeq) && !(typeof options.sessionId === 'string' && options.sessionId !== '')) {
      const scanned = await scanBackward({
        botId: id,
        parts,
        startPartIndex: parts.length - 1,
        startBeforeSeq: undefined,
        limit,
        signal,
        externalView,
        includeQuestions,
        includeTools,
      })
      let tipSeq = scanned.headTipSeq ?? -1
      for (let i = scanned.items.length - 1; i >= 0; i -= 1) {
        const item = scanned.items[i]
        if (item.sessionId === headPart.sessionId && Number.isInteger(item.seq) && item.seq > tipSeq) {
          tipSeq = item.seq
          break
        }
      }
      if (tipSeq < -1) tipSeq = -1
      if (!externalView) {
        const lastTextItem = scanned.items.findLast(item => item.kind !== 'divider' && item.text.trim() !== '')
        if (lastTextItem) previewCache.set(id, clipPreview(lastTextItem.text))
        if (tipSeq >= 0) lastSeqCache.set(id, tipSeq)
      }
      return {
        botId: id,
        sessionId: headPart.sessionId,
        sessionChanged: false,
        items: scanned.items,
        cursor: encodeMessageCursor(headPart.sessionId, tipSeq),
        hasMore: false,
        olderCursor: scanned.olderCursor,
        hasOlder: scanned.olderCursor !== null,
        running,
      }
    }

    // Mode C: Forward incremental catch-up (`after=<cursor>`)
    let reqSessionId = typeof options.sessionId === 'string' && options.sessionId !== '' ? options.sessionId : undefined
    let afterSeq = Number.isInteger(options.afterSeq) && options.afterSeq >= -1 ? options.afterSeq : -1
    if (forwardRaw !== undefined) {
      const decoded = decodeMessageCursor(forwardRaw)
      if (!decoded) throw backendError('Invalid cursor', 'bot/invalid', 400)
      reqSessionId = decoded.sessionId
      afterSeq = decoded.afterSeq
    }

    const headBounds = await resolvePartBounds(headPart)
    const sessionChanged = Boolean(reqSessionId && reqSessionId !== headPart.sessionId)
    const minAfterSeq = sessionChanged ? -1 : afterSeq

    if (!sessionChanged && headBounds.throughSeq !== undefined && minAfterSeq >= headBounds.throughSeq) {
      return {
        botId: id,
        sessionId: headPart.sessionId,
        sessionChanged: false,
        items: [],
        cursor: encodeMessageCursor(headPart.sessionId, minAfterSeq),
        hasMore: false,
        olderCursor: null,
        hasOlder: false,
        running,
      }
    }

    if (headBounds.boundThroughSeq !== undefined && headBounds.boundThroughSeq < 0) {
      return {
        botId: id,
        sessionId: headPart.sessionId,
        sessionChanged,
        items: [],
        cursor: encodeMessageCursor(headPart.sessionId, -1),
        hasMore: false,
        olderCursor: null,
        hasOlder: false,
        running,
      }
    }

    const collected = []
    let beforeSeq
    for (let pageIndex = 0; pageIndex < FORWARD_SCAN_MAX_PAGES; pageIndex += 1) {
      const page = await ctx.sessionController.page({
        address: { kind: 'session', sessionId: headPart.sessionId },
        ...(headBounds.throughSeq !== undefined ? { throughSeq: headBounds.throughSeq } : {}),
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        maxMessages: SCAN_PAGE_SIZE,
      }, signal)
      const rawEvents = (page.records ?? [])
        .map(record => record.event)
        .filter(ev => ev && (headBounds.boundThroughSeq === undefined || !Number.isInteger(ev.seq) || ev.seq <= headBounds.boundThroughSeq))
      if (rawEvents.length === 0) break
      collected.unshift(...rawEvents)
      const firstSeq = rawEvents[0]?.seq
      if (!page.hasMore || (Number.isInteger(firstSeq) && firstSeq <= minAfterSeq + 1)) break
      if (!Number.isInteger(firstSeq) || (beforeSeq !== undefined && firstSeq >= beforeSeq)) break
      beforeSeq = firstSeq
    }

    const events = collected
      .filter(ev => Number.isInteger(ev.seq) && ev.seq > minAfterSeq)
      .sort((a, b) => a.seq - b.seq)
    const seedTurn = events.length > 0 ? openTurnAt(ctx.get?.('sessionProjections'), headBounds.agent?.session, events[0]?.seq) : undefined
    const rawItems = events.length > 0
      ? (rt.displayItems?.(
          headPart.sessionId,
          events,
          headBounds.agent?.session,
          seedTurn,
          externalView ? { externalView: true, ...(includeQuestions ? { includeQuestions: true } : {}) } : undefined,
        ) ?? [])
      : []
    const { items: normalized, maxResultSeq } = mergeWithToolItems(
      normalizePartItems(headPart.sessionId, rawItems, { includeQuestions }),
      headPart.sessionId,
      collected,
      includeTools,
      minAfterSeq,
    )
    let cut = Math.min(limit, normalized.length)
    while (
      cut < normalized.length
      && Number.isInteger(normalized[cut].seq)
      && normalized[cut].seq === normalized[cut - 1].seq
    ) {
      cut += 1
    }
    const hasMore = cut < normalized.length
    const items = hasMore ? normalized.slice(0, cut) : normalized

    let nextSeq = minAfterSeq
    if (items.length > 0) {
      const lastItemSeq = items.at(-1)?.seq
      if (Number.isInteger(lastItemSeq) && lastItemSeq > nextSeq) nextSeq = lastItemSeq
      if (Number.isInteger(maxResultSeq) && maxResultSeq > nextSeq) nextSeq = maxResultSeq
    } else if (events.length > 0) {
      const lastEventSeq = events.at(-1)?.seq
      if (Number.isInteger(lastEventSeq) && lastEventSeq > nextSeq) nextSeq = lastEventSeq
    } else if (headBounds.throughSeq !== undefined && headBounds.throughSeq > nextSeq) {
      nextSeq = headBounds.throughSeq
    }

    if (!externalView) {
      const lastBotOrUser = items.findLast(item => item.text.trim() !== '')
      if (lastBotOrUser) previewCache.set(id, clipPreview(lastBotOrUser.text))
      if (nextSeq >= 0) lastSeqCache.set(id, nextSeq)
    }

    return {
      botId: id,
      sessionId: headPart.sessionId,
      sessionChanged,
      items,
      cursor: encodeMessageCursor(headPart.sessionId, nextSeq),
      hasMore,
      olderCursor: null,
      hasOlder: false,
      running,
    }
  }

  function wrapBackendActionError(error) {
    if (Number.isInteger(error?.status)) return error
    if (error?.code === 'bot/not-found') return backendError(error.message || 'Not found', 'bot/not-found', 404)
    if (error?.code === 'bot/read-only') return backendError(error.message || 'Read-only', 'bot/read-only', 503)
    if (error?.code === 'bot/refused') return backendError(error.message || 'Refused', 'bot/refused', 403)
    return backendError(error?.message || 'Invalid request', typeof error?.code === 'string' ? error.code : 'bot/invalid', 400)
  }

  async function requireWritableHost() {
    await ensureLoaded()
    const readOnly = rt.readOnly?.()
    if (readOnly !== undefined) throw backendError(readOnly, 'bot/read-only', 503)
  }

  async function createEdgeBot({ name, role, instructions }) {
    await requireWritableHost()
    // Remote creators cannot opt into host tools or choose a workspace.
    let bot
    try {
      bot = await rt.createBot({
        name, role, instructions,
        dshAccess: { mode: 'restrict', skills: false, deny: ['*'] },
      })
    } catch (error) {
      if (error?.message?.includes('already exists')) throw backendError('名称已被使用，请换一个名称。', 'bot/name-taken', 409)
      rt.warn?.('ds-bot: edge creation failed: %s', error?.message)
      throw backendError('创建失败，请检查 Bot 名称和默认模型配置。', 'bot/invalid', 400)
    }
    // The default model must not be a local agent: it would run CLI tools
    // outside the dshAccess policy that the Edge restriction relies on.
    if (isLocalAgentModel(rt, bot?.model) || isLocalAgentModel(rt, bot?.appliedModel)) {
      try { await rt.deleteBot?.(bot.id) } catch { /* best effort; creation is refused below */ }
      throw backendError('Edge Bots cannot use a local-agent model.', 'bot/refused', 403)
    }
    return { id: bot.id }
  }

  async function requireWritableBot(botId) {
    await requireWritableHost()
    const id = String(botId ?? '')
    const bot = rt.botOf?.(id)
    if (!bot) throw backendError('Unknown Bot', 'bot/not-found', 404)
    return { id, bot }
  }

  function botIsActive(id, bot) {
    if (bot?.running === true) return true
    if (rt.workView?.()?.[id]) return true
    const sessions = [rt.chatOf?.(id), ...(typeof rt.groupSessionsOf === 'function' ? rt.groupSessionsOf(id) ?? [] : [])]
      .filter(sessionId => typeof sessionId === 'string' && sessionId !== '')
    return sessions.some(sessionId => activeTurns.has(sessionId) || rt.live?.get?.(sessionId)?.turn !== undefined)
  }

  async function copyEdgeBot(botId, name) {
    const { bot } = await requireWritableBot(botId)
    const copyName = typeof name === 'string' ? name.trim() : ''
    if (copyName === '') throw backendError('请填写副本名称。', 'bot/invalid', 400)
    if (copyName.length > 40) throw backendError('副本名称最多 40 个字符。', 'bot/invalid', 400)
    // A copy keeps only the profile text; secrets, tools, permissions and the
    // workspace stay with the source Bot.
    return createEdgeBot({
      name: copyName,
      role: typeof bot.role === 'string' ? bot.role : '',
      instructions: typeof bot.instructions === 'string' ? bot.instructions : '',
    })
  }

  async function deleteEdgeBot(botId) {
    const { id, bot } = await requireWritableBot(botId)
    const mainIds = Array.isArray(rt.state?.mainBotIds) ? rt.state.mainBotIds : []
    const isMain = typeof rt.isMain === 'function' ? rt.isMain(id) === true : mainIds.includes(id)
    if (isMain) throw backendError('主 Bot 不能删除，请先取消其主 Bot 身份。', 'bot/refused', 403)
    if (botIsActive(id, bot)) throw backendError('正在运行的 Bot 不能删除。', 'bot/busy', 409)
    if (typeof rt.deleteBot !== 'function') {
      throw backendError('Deleting a Bot is unavailable on this host.', 'bot/not-found', 501)
    }
    try {
      await rt.deleteBot(id)
    } catch (error) {
      if (/Main Bot cannot be deleted/i.test(String(error?.message ?? ''))) {
        throw backendError(error.message, 'bot/refused', 403)
      }
      throw wrapBackendActionError(error)
    }
    return { ok: true }
  }

  async function getBotSettings(botId) {
    await ensureLoaded()
    const id = String(botId ?? '')
    const bot = rt.botOf?.(id)
    if (!bot) return null
    let rawModels = Array.isArray(rt.cachedCatalog?.()) ? rt.cachedCatalog() : []
    if (rawModels.length === 0 && typeof rt.catalog === 'function') {
      try { await rt.catalog() } catch { /* fall back to cached catalog */ }
      rawModels = Array.isArray(rt.cachedCatalog?.()) ? rt.cachedCatalog() : []
    }
    const models = rawModels.map(m => ({
      ref: m.ref,
      provider: m.provider,
      providerName: m.providerName ?? m.provider,
      id: m.id,
      name: m.name ?? m.id,
      needsKey: Boolean(m.needsKey),
      reasoning: m.reasoning ?? null,
    }))
    const rawCaps = Array.isArray(rt.capabilityLibraryView?.()) ? rt.capabilityLibraryView() : []
    const capabilities = rawCaps.map(item => ({
      name: item.name,
      kind: item.kind,
      description: typeof item.description === 'string' ? item.description : '',
      builtin: Boolean(item.builtin),
      ...(item.disabled === true ? { disabled: true } : {}),
    }))
    const mainBotIds = Array.isArray(rt.state?.mainBotIds) ? rt.state.mainBotIds : []
    const isMain = mainBotIds.includes(bot.id)
    const onlyMain = isMain && mainBotIds.length <= 1
    let inspected = null
    try {
      inspected = await inspectBotDshCapabilities(rt, id)
    } catch { /* fall back to roster-level view when live inspection is unavailable */ }
    const equipment = inspected?.equipment
      ? {
          ...inspected.equipment,
          ...(typeof rt.isMain !== 'function'
            ? { governanceTools: isMain ? [...MAIN_GOVERNANCE_TOOLS] : [...NORMAL_GOVERNANCE_TOOLS] }
            : {}),
        }
      : null
    const dshAccess = inspected?.dshAccess ?? normalizeDshAccess(bot.dshAccess)
    const rawSecrets = typeof rt.secretsView === 'function' ? rt.secretsView() : []
    const secretsInScope = Array.isArray(rawSecrets)
      ? rawSecrets
          .filter(entry => typeof entry?.name === 'string' && entry.name !== '' && (entry.scope === 'all' || (Array.isArray(entry.scope) && entry.scope.includes(bot.id))))
          .map(entry => entry.name)
      : []
    return {
      bot: {
        id: bot.id,
        name: bot.name,
        role: typeof bot.role === 'string' ? bot.role : '',
        instructions: typeof bot.instructions === 'string' ? bot.instructions : '',
        color: typeof bot.color === 'string' ? bot.color : null,
        avatarShape: typeof bot.avatar?.shape === 'string' ? bot.avatar.shape : null,
        model: typeof bot.model === 'string' ? bot.model : null,
        appliedModel: typeof bot.appliedModel === 'string' ? bot.appliedModel : null,
        effort: typeof bot.effort === 'string' ? bot.effort : null,
        permission: typeof bot.permission === 'string' ? bot.permission : null,
        workDir: typeof bot.workDir === 'string' ? bot.workDir : '',
        extraDirs: Array.isArray(bot.extraDirs) ? bot.extraDirs.filter(d => typeof d === 'string') : [],
        isMain,
        onlyMain,
        pinned: bot.pinned === true,
        hidden: bot.hidden === true,
        capabilities: Array.isArray(bot.capabilities) ? [...bot.capabilities] : [],
        packs: Array.isArray(bot.packs) ? [...bot.packs] : [],
        capabilityDeny: Array.isArray(bot.capabilityDeny) ? [...bot.capabilityDeny] : [],
        dshAccess,
        // Visible grant state only: which selected IDs are effective right now and
        // which legacy IDs still need a human decision. Storage credentials stay here.
        ...(Array.isArray(bot.dshAccess?.selected) || Array.isArray(bot.grantRecords) || Array.isArray(bot.pendingLegacyIds)
          ? { effectiveGrantIds: effectiveGrantIds(rt, bot), pendingLegacyIds: pendingLegacyGrantIds(bot) }
          : {}),
        dshAccessRevision: Number.isInteger(bot.dshAccessRevision) && bot.dshAccessRevision >= 0 ? bot.dshAccessRevision : 0,
      },
      models,
      defaultModel: rt.cachedDefault?.() ?? rt.defaultRef?.() ?? null,
      permissions: rt.permissionCatalog?.() ?? null,
      capabilities,
      equipment,
      secretsInScope,
      memoryEnabled: Boolean(rt.memoryEnabled && typeof rt.memoryEndpoint === 'function'),
      schedulesAvailable: typeof rt.scheduleEndpoint === 'function',
    }
  }

  const RESTRICTED_SETTINGS_KEYS = Object.freeze(['permission', 'workDir', 'extraDirs', 'isMain', 'dshAccess'])

  async function updateBotSettings(botId, patch = {}) {
    const { id, bot } = await requireWritableBot(botId)
    if (patch && typeof patch === 'object' && RESTRICTED_SETTINGS_KEYS.some(key => Object.hasOwn(patch, key) && patch[key] !== undefined)) {
      throw backendError('Permission, workspace directories, DSH access, and Main Bot role can only be changed on the desktop host.', 'bot/refused', 403)
    }
    const allowedKeys = [
      'name', 'role', 'instructions', 'color', 'model', 'changeEngine',
      'effort',
    ]
    const botPatch = {}
    for (const key of allowedKeys) {
      if (Object.hasOwn(patch, key) && patch[key] !== undefined) {
        botPatch[key] = patch[key]
      }
    }
    if (isLocalAgentModel(rt, botPatch.model) && botDeniesAllTools(bot)) {
      throw backendError('此 Bot 禁止了全部工具，不能改用本地代理模型。', 'bot/refused', 403)
    }
    if (Object.hasOwn(patch, 'avatar')) {
      if (patch.avatar === null) {
        botPatch.avatar = null
      } else if (patch.avatar && typeof patch.avatar === 'object' && typeof patch.avatar.shape === 'string') {
        botPatch.avatar = {
          shape: patch.avatar.shape,
          ...(typeof bot.avatar?.image === 'string' && bot.avatar.image !== '' ? { image: bot.avatar.image } : {}),
        }
      }
    }
    try {
      if (Object.keys(botPatch).length > 0) {
        await rt.updateBot(id, botPatch)
      }
      if (typeof patch.pinned === 'boolean' || typeof patch.hidden === 'boolean') {
        await rt.setFlags(id, {
          ...(typeof patch.pinned === 'boolean' ? { pinned: patch.pinned } : {}),
          ...(typeof patch.hidden === 'boolean' ? { hidden: patch.hidden } : {}),
        })
      }
    } catch (error) {
      throw wrapBackendActionError(error)
    }
    return getBotSettings(id)
  }

  async function updateEdgeAdminSettings(botId, patch = {}) {
    const { id, bot } = await requireWritableBot(botId)
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw backendError('Invalid admin settings.', 'bot/invalid', 400)
    }
    if (Object.keys(patch).some(key => !RESTRICTED_SETTINGS_KEYS.includes(key) && key !== 'dshAccessExpectedRevision')) {
      throw backendError('管理设置只能修改权限、工作目录、附加目录、主 Bot 身份和 DSH 访问策略。', 'bot/refused', 403)
    }
    const botPatch = {}
    for (const key of ['permission', 'workDir', 'extraDirs', 'dshAccess']) {
      if (Object.hasOwn(patch, key) && patch[key] !== undefined) {
        if (key === 'dshAccess' && patch[key] !== null) {
          try {
            validateDshAccessInput(patch[key])
          } catch (error) {
            throw backendError(error.message, 'bot/invalid', 400)
          }
        }
        botPatch[key] = patch[key]
      }
    }
    if (Object.hasOwn(patch, 'dshAccessExpectedRevision') && patch.dshAccessExpectedRevision !== undefined) {
      if (!Object.hasOwn(botPatch, 'dshAccess')) {
        throw backendError('dshAccessExpectedRevision requires dshAccess.', 'bot/invalid', 400)
      }
      if (!Number.isInteger(patch.dshAccessExpectedRevision) || patch.dshAccessExpectedRevision < 0) {
        throw backendError('dshAccessExpectedRevision must be a non-negative integer.', 'bot/invalid', 400)
      }
      botPatch.dshAccessExpectedRevision = patch.dshAccessExpectedRevision
    }
    const hasMain = Object.hasOwn(patch, 'isMain') && patch.isMain !== undefined
    if (hasMain && typeof patch.isMain !== 'boolean') {
      throw backendError('isMain must be a boolean.', 'bot/invalid', 400)
    }
    const nextDshAccess = Object.hasOwn(botPatch, 'dshAccess') ? botPatch.dshAccess : bot.dshAccess
    if (botDeniesAllTools({ dshAccess: nextDshAccess })
      && (isLocalAgentModel(rt, bot.model) || isLocalAgentModel(rt, bot.appliedModel))) {
      throw backendError('本地代理模型会绕过 DSH 工具禁令，不能为该 Bot 启用此策略。', 'bot/refused', 403)
    }
    if (hasMain && patch.isMain === false) {
      const mainIds = Array.isArray(rt.state?.mainBotIds) ? rt.state.mainBotIds : undefined
      const isMain = typeof rt.isMain === 'function' ? rt.isMain(id) === true : mainIds?.includes(id) === true
      if (isMain && mainIds !== undefined && mainIds.length <= 1) {
        throw backendError('团队至少需要一个主 Bot。', 'bot/refused', 403)
      }
    }
    try {
      if (Object.keys(botPatch).length > 0) await rt.updateBot(id, botPatch)
      if (hasMain && typeof rt.setMain === 'function') await rt.setMain(id, patch.isMain)
      else if (hasMain) throw new Error('Changing the Main Bot role is unavailable on this host.')
    } catch (error) {
      throw wrapBackendActionError(error)
    }
    return getBotSettings(id)
  }

  async function setBotCapability(botId, body = {}) {
    const { id, bot } = await requireWritableBot(botId)
    if (typeof rt.capabilityEndpoint !== 'function') {
      throw backendError('Capabilities are unavailable on this host.', 'bot/not-found', 501)
    }
    const hasDenied = body.denied !== undefined
    if (hasDenied && typeof body.denied !== 'boolean') {
      throw backendError('denied must be true or false.', 'bot/invalid', 400)
    }
    if ((!hasDenied || body.attached !== undefined) && typeof body.attached !== 'boolean') {
      throw backendError('attached must be a boolean.', 'bot/invalid', 400)
    }
    if (body.mode !== undefined && body.mode !== 'always' && body.mode !== 'catalog') {
      throw backendError('Capability mode must be always or catalog.', 'bot/invalid', 400)
    }
    const name = String(body.name ?? '')
    if (name.trim() === '') throw backendError('请选择要变更的能力。', 'bot/invalid', 400)
    // A fully denied Bot has no use for a capability; mounting one would still
    // launch MCP processes and grow the attack surface behind deny: ['*'].
    if ((body.attached || body.denied === false) && botDeniesAllTools(bot)) {
      throw backendError('此 Bot 禁止了全部工具，不能附加能力。', 'bot/refused', 403)
    }
    const mode = body.mode
    try {
      await rt.capabilityEndpoint('bot-capability', {
        botId: id,
        name,
        ...(body.attached === undefined ? {} : { attached: body.attached }),
        ...(hasDenied ? { denied: body.denied } : {}),
        ...(mode ? { mode } : {}),
      })
    } catch (error) {
      throw wrapBackendActionError(error)
    }
    return getBotSettings(id)
  }

  async function listBotMemory(botId) {
    await ensureLoaded()
    const id = String(botId ?? '')
    if (!rt.botOf?.(id)) throw backendError('Unknown Bot', 'bot/not-found', 404)
    if (!rt.memoryEnabled || typeof rt.memoryEndpoint !== 'function') {
      return { enabled: false, entries: [] }
    }
    const view = await rt.memoryEndpoint('memory-view', { botId: id })
    return { enabled: true, entries: Array.isArray(view?.entries) ? view.entries : [] }
  }

  async function mutateBotMemory(botId, body = {}) {
    const { id } = await requireWritableBot(botId)
    if (!rt.memoryEnabled || typeof rt.memoryEndpoint !== 'function') {
      throw backendError('Memory is turned off on this host.', 'bot/not-found', 400)
    }
    const scope = body.scope === 'team' ? 'team' : 'own'
    const action = String(body.action ?? '')
    let view
    try {
      if (action === 'add') {
        if (typeof rt.memoryAdd !== 'function') {
          throw backendError('Adding memory is unavailable on this host.', 'bot/invalid', 400)
        }
        view = await rt.memoryAdd({
          botId: id,
          scope,
          text: String(body.text ?? ''),
          type: body.type,
          name: body.name,
          pin: body.pin === true,
        })
      } else if (action === 'pin') {
        view = await rt.memoryEndpoint('memory-pin', {
          botId: id,
          scope,
          file: body.file,
          topic: body.topic,
          pin: body.pin === true,
        })
      } else if (action === 'forget') {
        view = await rt.memoryEndpoint('memory-forget', {
          botId: id,
          scope,
          file: body.file,
          topic: body.topic,
        })
      } else {
        throw backendError('Unsupported memory action.', 'bot/invalid', 400)
      }
    } catch (error) {
      throw wrapBackendActionError(error)
    }
    return { enabled: true, entries: Array.isArray(view?.entries) ? view.entries : [] }
  }

  async function listBotSchedules(botId) {
    await ensureLoaded()
    const id = String(botId ?? '')
    if (!rt.botOf?.(id)) throw backendError('Unknown Bot', 'bot/not-found', 404)
    if (typeof rt.scheduleEndpoint !== 'function') {
      return { available: false, canPause: false, tasks: [] }
    }
    const view = await rt.scheduleEndpoint('schedules', {}, { remote: true })
    const rawTasks = Array.isArray(view?.tasks) ? view.tasks : []
    const tasks = rawTasks.filter(task => task?.botId === id && task?.roomId === undefined)
    return {
      available: Boolean(view?.available),
      canPause: Boolean(view?.canPause),
      tasks,
    }
  }

  async function mutateBotSchedule(botId, body = {}) {
    const { id } = await requireWritableBot(botId)
    if (typeof rt.scheduleEndpoint !== 'function') {
      throw backendError('Schedules are unavailable on this host.', 'bot/not-found', 400)
    }
    const action = String(body.action ?? '')
    try {
      if (action === 'create') {
        if (body.mode === 'script') {
          throw backendError('Check-script tasks can only be created on this computer.', 'bot/invalid', 400)
        }
        await rt.scheduleEndpoint('schedule-create', {
          target: id,
          title: body.title,
          prompt: body.prompt,
          when: body.when,
        }, { remote: true })
      } else if (action === 'pause' || action === 'delete') {
        const current = await listBotSchedules(id)
        const task = current.tasks.find(t => t.id === body.id)
        if (!task) {
          throw backendError('No such task for this Bot.', 'bot/not-found', 404)
        }
        if (action === 'pause') {
          await rt.scheduleEndpoint('schedule-pause', {
            id: task.id,
            sessionId: task.sessionId,
            active: body.active === true,
          }, { remote: true })
        } else {
          await rt.scheduleEndpoint('schedule-delete', {
            id: task.id,
            sessionId: task.sessionId,
          }, { remote: true })
        }
      } else {
        throw backendError('Unsupported schedule action.', 'bot/invalid', 400)
      }
    } catch (error) {
      throw wrapBackendActionError(error)
    }
    return listBotSchedules(id)
  }

  async function startNewPart(botId) {
    const { id } = await requireWritableBot(botId)
    if (typeof rt.recoverNewPart !== 'function') {
      throw backendError('Starting a new conversation part is unavailable.', 'bot/invalid', 400)
    }
    try {
      await rt.recoverNewPart(id, undefined, { manual: true })
    } catch (error) {
      throw wrapBackendActionError(error)
    }
    return { ok: true, botId: id }
  }

  const botPlugins = createBotPluginLayer(rt)
  rt.botPlugins = botPlugins

  return {
    apiVersion: 2,
    ensureLoaded,
    acquireWriteLease,
    getWriteLease,
    assertWriteLease,
    getHostState,
    onWriteLeaseChanged: (listener) => {
      leaseListeners.add(listener)
      return () => leaseListeners.delete(listener)
    },
    getUiKit: () => UI_KIT,
    createEdgeBot,
    copyEdgeBot,
    deleteEdgeBot,
    listBots,
    getBot,
    getBotSettings,
    updateBotSettings,
    updateEdgeAdminSettings,
    setBotCapability,
    listBotMemory,
    mutateBotMemory,
    listBotSchedules,
    mutateBotSchedule,
    startNewPart,
    sendMessage,
    ensureExternalThread,
    listExternalThreads,
    archiveExternalThread,
    sendExternalMessage,
    answerExternalQuestion,
    cancelExternalRun,
    getExternalRunSnapshots,
    listExternalRunsUpdatedSince,
    registerEdgeAdmin,
    stopBot: async botId => rt.stopChat(String(botId ?? '')),
    listMessagesAfter,
    registerTool: botPlugins.registerTool,
    registerSkillProvider: botPlugins.registerSkillProvider,
    registerPromptSection: botPlugins.registerPromptSection,
    registerPromptContext: botPlugins.registerPromptContext,
    mountPlugin: botPlugins.mountPlugin,
    listBotPlugins: botPlugins.listBotPlugins,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    dispose: () => {
      const done = botPlugins.dispose()
      offSessionEvent?.()
      offSaved?.()
      offAdopted?.()
      offWriteLease?.()
      offBotDelete?.()
      offExternalRunChanged?.()
      rt.edgeAdminController = undefined
      listeners.clear()
      leaseListeners.clear()
      activeTurns.clear()
      previewCache.clear()
      lastSeqCache.clear()
      return done
    },
  }
}

const REQUIRED_ADDON_API_VERSION = 2
const DEFAULT_EDGE_ADDON_POLL_MS = 2000

function readStatSafe(path) {
  try { return lstatSync(path) } catch { return null }
}

function readJsonSafe(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

function isContainedInDir(targetPath, rootRealDir) {
  const rel = relative(rootRealDir, targetPath)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function readEdgeAddonState(dshHome) {
  const gatewayDir = join(dshHome, 'dk-dsh-gateway')
  const addonDir = join(gatewayDir, 'addon')
  if (!existsSync(addonDir)) return null
  try {
    if (lstatSync(gatewayDir).isSymbolicLink() || lstatSync(addonDir).isSymbolicLink()) {
      return { invalid: true, fmt: 'ds-bot: refusing symlinked edge-gateway addon at %s', arg: addonDir }
    }
    const realAddonDir = realpathSync(addonDir)
    const currentPointerPath = join(addonDir, 'current.json')
    let releaseDir = addonDir
    let pointerSig = ''
    if (existsSync(currentPointerPath)) {
      if (lstatSync(currentPointerPath).isSymbolicLink()) {
        return { invalid: true, fmt: 'ds-bot: refusing symlinked edge-gateway pointer at %s', arg: currentPointerPath }
      }
      const realPointer = realpathSync(currentPointerPath)
      if (!isContainedInDir(realPointer, realAddonDir)) {
        return { invalid: true, fmt: 'ds-bot: refusing edge-gateway pointer outside %s', arg: realAddonDir }
      }
      const pointer = readJsonSafe(currentPointerPath)
      if (!pointer || typeof pointer.release !== 'string' || pointer.release.trim() === '' || isAbsolute(pointer.release)) {
        return { invalid: true, fmt: 'ds-bot: invalid edge-gateway current.json at %s', arg: currentPointerPath }
      }
      releaseDir = join(addonDir, pointer.release)
      if (!existsSync(releaseDir)) {
        return { invalid: true, fmt: 'ds-bot: missing edge-gateway release at %s', arg: releaseDir }
      }
      if (lstatSync(releaseDir).isSymbolicLink()) {
        return { invalid: true, fmt: 'ds-bot: refusing symlinked edge-gateway release at %s', arg: releaseDir }
      }
      const realReleaseDir = realpathSync(releaseDir)
      if (!isContainedInDir(realReleaseDir, realAddonDir)) {
        return { invalid: true, fmt: 'ds-bot: refusing edge-gateway release outside %s', arg: realAddonDir }
      }
      pointerSig = `${pointer.sig ?? pointer.release}:`
    }
    const entryPath = join(releaseDir, 'index.js')
    if (!existsSync(entryPath)) return null
    if (lstatSync(entryPath).isSymbolicLink()) {
      return { invalid: true, fmt: 'ds-bot: refusing symlinked edge-gateway addon at %s', arg: entryPath }
    }
    const realReleaseDir = realpathSync(releaseDir)
    const realEntryPath = realpathSync(entryPath)
    if (!realEntryPath.startsWith(realReleaseDir + sep) || (releaseDir !== addonDir && !isContainedInDir(realEntryPath, realAddonDir))) {
      return { invalid: true, fmt: 'ds-bot: refusing edge-gateway addon outside %s', arg: realAddonDir }
    }
    const manifestPath = join(releaseDir, 'package.json')
    if (existsSync(manifestPath) && lstatSync(manifestPath).isSymbolicLink()) {
      return { invalid: true, fmt: 'ds-bot: refusing symlinked edge-gateway manifest at %s', arg: manifestPath }
    }
    const manifest = existsSync(manifestPath) ? readJsonSafe(manifestPath) : null
    const entryStat = lstatSync(entryPath)
    const metaStat = readStatSafe(join(releaseDir, '.installed.json'))
    const cfgStat = readStatSafe(join(gatewayDir, 'config.json'))
    const manifestStat = readStatSafe(manifestPath)
    const addonSig = `${pointerSig}${Math.trunc(entryStat.mtimeMs)}:${Math.trunc(metaStat?.mtimeMs ?? 0)}:${Math.trunc(manifestStat?.mtimeMs ?? 0)}`
    const fullSig = `${addonSig}|${Math.trunc(cfgStat?.mtimeMs ?? 0)}:${cfgStat?.size ?? 0}`
    return { entryPath, manifestPath, manifest, dshHome, addonSig, fullSig }
  } catch (error) {
    return { invalid: true, fmt: 'ds-bot: failed to validate edge-gateway addon: %s', arg: error?.message ?? error }
  }
}

export function loadOptionalEdgeGatewayAddon(rt, backend) {
  const warn = (fmt, ...args) => {
    if (typeof rt.warn === 'function') rt.warn(fmt, ...args)
    else rt.ctx?.logger?.warn?.(fmt, ...args)
  }
  const dshHome = (typeof rt.dshHome === 'string' && rt.dshHome.trim() !== '')
    ? rt.dshHome.trim()
    : (process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'))

  let disposed = false
  let activeSig = null
  let loadedAddonSig = null
  let loadedMod = null
  let addonHandle = null
  let lastWarnReason = null
  let reconcileQueue = Promise.resolve()
  const addonCleanups = []

  const stopCurrentAddon = async () => {
    const handle = addonHandle
    addonHandle = null
    if (typeof handle?.dispose === 'function') {
      try { await handle.dispose() } catch (error) {
        warn('ds-bot: edge-gateway addon dispose failed: %s', error?.message ?? error)
      }
    }
    const pending = addonCleanups.splice(0)
    for (const cleanup of pending) {
      try { await cleanup() } catch (error) {
        warn('ds-bot: edge-gateway addon cleanup failed: %s', error?.message ?? error)
      }
    }
  }

  const addonCtx = {
    dkBots: backend,
    get: key => (key === 'dkBots' ? backend : rt.ctx?.get?.(key)),
    logger: rt.ctx?.logger,
    effect: (fn) => {
      const cleanup = fn?.()
      if (typeof cleanup === 'function') {
        if (disposed) void Promise.resolve(cleanup()).catch(() => {})
        else addonCleanups.push(cleanup)
      }
    },
  }

  const runReconcile = async () => {
    if (disposed) return
    const next = readEdgeAddonState(dshHome)
    if (next?.invalid) {
      const reasonKey = `${next.fmt}:${next.arg}`
      if (reasonKey !== lastWarnReason) {
        lastWarnReason = reasonKey
        warn(next.fmt, next.arg)
      }
      activeSig = null
      loadedAddonSig = null
      loadedMod = null
      await stopCurrentAddon()
      return
    }
    lastWarnReason = null
    const nextSig = next ? next.fullSig : null
    if (nextSig === activeSig) return
    activeSig = nextSig
    await stopCurrentAddon()
    if (disposed || !next) {
      if (!next) {
        loadedAddonSig = null
        loadedMod = null
      }
      return
    }
    try {
      if (next.manifest?.dkBotsAddonApiVersion !== REQUIRED_ADDON_API_VERSION) {
        warn(
          'ds-bot: refusing edge-gateway addon at %s: manifest dkBotsAddonApiVersion must be %d (got %s)',
          next.manifestPath,
          REQUIRED_ADDON_API_VERSION,
          String(next.manifest?.dkBotsAddonApiVersion ?? 'missing'),
        )
        return
      }
      if (loadedAddonSig !== next.addonSig || !loadedMod) {
        const modUrl = `${pathToFileURL(next.entryPath).href}?m=${encodeURIComponent(next.addonSig)}`
        loadedMod = await import(modUrl)
        loadedAddonSig = next.addonSig
      }
      if (disposed) return
      if (loadedMod?.addonApiVersion !== REQUIRED_ADDON_API_VERSION) {
        warn(
          'ds-bot: refusing edge-gateway addon at %s: module addonApiVersion must be %d (got %s)',
          next.entryPath,
          REQUIRED_ADDON_API_VERSION,
          String(loadedMod?.addonApiVersion ?? 'missing'),
        )
        return
      }
      if (typeof loadedMod?.apply !== 'function') {
        warn('ds-bot: edge-gateway addon at %s does not export apply()', next.entryPath)
        return
      }
      addonHandle = await loadedMod.apply(addonCtx, { dshHome })
      if (disposed) await stopCurrentAddon()
    } catch (error) {
      warn('ds-bot: edge-gateway addon failed: %s', error?.message ?? error)
    }
  }

  const reconcile = () => {
    reconcileQueue = reconcileQueue.then(runReconcile, runReconcile)
    return reconcileQueue
  }

  const ready = reconcile()
  const pollMs = Number.isInteger(rt.config?.edgeAddonPollMs) && rt.config.edgeAddonPollMs >= 0
    ? rt.config.edgeAddonPollMs
    : DEFAULT_EDGE_ADDON_POLL_MS
  const watchTimer = pollMs > 0
    ? setInterval(() => {
        if (!disposed) void reconcile()
      }, pollMs)
    : null
  watchTimer?.unref?.()

  return {
    ready,
    dispose: async () => {
      if (disposed) {
        await reconcileQueue.catch(() => {})
        return
      }
      disposed = true
      if (watchTimer) clearInterval(watchTimer)
      await reconcileQueue.catch(() => {})
      await stopCurrentAddon()
    },
  }
}

export function install(rt) {
  const { ctx } = rt
  const backend = createRtBackend(rt)
  rt.listExternalThreads = backend.listExternalThreads
  rt.readExternalThreadMessages = backend.listMessagesAfter
  const disposeProvide = typeof ctx?.provide === 'function' ? ctx.provide('dkBots', backend) : undefined
  const edgeAddon = loadOptionalEdgeGatewayAddon(rt, backend)
  if (Array.isArray(rt.config?.botPlugins) && rt.config.botPlugins.length > 0) {
    void rt.botPlugins?.loadConfiguredPlugins?.(rt.config.botPlugins)
  }
  ctx.effect?.(() => async () => {
    await edgeAddon?.dispose?.()
    await rt.botPlugins?.dispose?.()
    await backend.dispose()
    if (!ctx.fiber && typeof disposeProvide === 'function') {
      disposeProvide()
    }
  }, 'ds-bot: dkBots service')
  return backend
}
