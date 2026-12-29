// Domain-agnostic adapter for external plugin session-scoped request cards.
//
// Any independent DSH plugin can register a request source on
// `window.dshBot.registerRequestSource({ id, getItems, subscribe })` with
// pre-localized item fields and callbacks. DK Bots maps each item strictly to
// its owning Bot DM, room (stable `room.id`), or root external thread — never
// falling back to Chief or blank sessions — and renders them uniformly in the
// conversation tail, Inbox, and sidebar indicators.
import { createElement as h, useState, useSyncExternalStore } from 'react'
import { t } from './i18n.js'
import { DeepView } from './ui/deep-view.js'

const EMPTY_LIST = Object.freeze([])
const EMPTY_OBJ = Object.freeze({})

const sources = new Map()
const listeners = new Set()
let version = 0
let cachedSnapshot = Object.freeze({ version: 0, entries: EMPTY_LIST })

const nonEmpty = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : '')

function notify() {
  version += 1
  const entries = []
  for (const rec of sources.values()) {
    let raw
    try {
      raw = rec.source.getItems()
    } catch {
      raw = EMPTY_LIST
    }
    if (!Array.isArray(raw) || raw.length === 0) continue
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const id = nonEmpty(item.id)
      if (!id) continue
      const uid = `${rec.id}:${id}`
      entries.push({ ...item, sourceId: rec.id, id, uid })
    }
  }
  cachedSnapshot = Object.freeze({ version, entries })
  for (const fn of listeners) {
    try { fn() } catch {}
  }
}

export function registerRequestSource(source) {
  if (!source || typeof source !== 'object') return () => {}
  const id = nonEmpty(source.id)
  if (!id || typeof source.getItems !== 'function') return () => {}
  const existing = sources.get(id)
  if (existing) {
    try { existing.off?.() } catch {}
    sources.delete(id)
  }
  let off = null
  if (typeof source.subscribe === 'function') {
    try {
      const res = source.subscribe(() => notify())
      if (typeof res === 'function') off = res
    } catch {}
  }
  const rec = { id, source, off }
  sources.set(id, rec)
  notify()
  return () => {
    if (sources.get(id) !== rec) return
    try { rec.off?.() } catch {}
    sources.delete(id)
    notify()
  }
}

export function clearRequestSources() {
  if (sources.size === 0) return
  for (const rec of sources.values()) {
    try { rec.off?.() } catch {}
  }
  sources.clear()
  notify()
}

function subscribeRequests(listener) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function getRequestsSnapshot() {
  return cachedSnapshot
}

export function useExtensionRequestsSnapshot() {
  return useSyncExternalStore(subscribeRequests, getRequestsSnapshot, () => cachedSnapshot)
}

/**
 * Strictly maps an extension request item's trusted `sessionId` /
 * `parentSessionId` to its DK Bots owner (`bot`, `room`, or `external-thread`).
 * Unscoped items return `null` and never fall back to any Bot or chat.
 */
export function resolveExtensionRequestOwner(item, roster) {
  if (!item || !roster) return null
  const candidates = [nonEmpty(item.sessionId), nonEmpty(item.parentSessionId)].filter(Boolean)
  if (candidates.length === 0) return null

  const sessionOwners = roster.sessionOwners && typeof roster.sessionOwners === 'object' ? roster.sessionOwners : null
  const extThreads = Array.isArray(roster.externalThreads) ? roster.externalThreads : EMPTY_LIST
  const rooms = Array.isArray(roster.rooms) ? roster.rooms : EMPTY_LIST

  for (const sid of candidates) {
    const mapped = sessionOwners && Object.hasOwn(sessionOwners, sid) ? sessionOwners[sid] : null
    if (mapped && typeof mapped === 'object') {
      if (mapped.kind === 'external-thread' && nonEmpty(mapped.botId) && nonEmpty(mapped.threadId)) {
        return { kind: 'external-thread', botId: mapped.botId, threadId: mapped.threadId }
      }
      if (mapped.kind === 'room' && nonEmpty(mapped.roomId)) {
        return { kind: 'room', roomId: mapped.roomId }
      }
      if (mapped.kind === 'bot' && nonEmpty(mapped.botId)) {
        return { kind: 'bot', botId: mapped.botId }
      }
    }
    const ext = extThreads.find(tr => tr && (
      tr.sessionId === sid
      || (Array.isArray(tr.segmentSessionIds) && tr.segmentSessionIds.includes(sid))
    ))
    if (ext && nonEmpty(ext.botId) && nonEmpty(ext.threadId)) {
      return { kind: 'external-thread', botId: ext.botId, threadId: ext.threadId }
    }
    const bot = roster.byId?.[sid]
    if (bot && nonEmpty(bot.id)) return { kind: 'bot', botId: bot.id }
    const room = roster.roomsById?.[sid]
    if (room && nonEmpty(room.id)) return { kind: 'room', roomId: room.id }
    const memberRoom = rooms.find(r => r && nonEmpty(r.id) && (
      (Array.isArray(r.parts) && r.parts.includes(sid))
      || (r.memberSessions && typeof r.memberSessions === 'object' && Object.values(r.memberSessions).includes(sid))
    ))
    if (memberRoom) return { kind: 'room', roomId: memberRoom.id }
  }
  return null
}

function waitLabelFor(items) {
  if (!Array.isArray(items) || items.length === 0) return null
  const formatter = items[0]?.formatWaitLabel
  if (typeof formatter === 'function') {
    try {
      const formatted = formatter(items.length)
      if (typeof formatted === 'string' && formatted.trim() !== '') return formatted
    } catch {}
  }
  return items.length === 1 ? t('1 pending request') : t('{count} pending requests', { count: items.length })
}

let cachedIndexKey = null
let cachedIndexValue = null

const EMPTY_INDEX = Object.freeze({
  byBot: EMPTY_OBJ,
  byRoom: EMPTY_OBJ,
  byExternalThread: EMPTY_OBJ,
  byRef: EMPTY_OBJ,
  inboxItems: EMPTY_LIST,
  totalCount: 0,
  waitLabelFor,
})

export function buildExtensionRequestIndex(snapshot, roster) {
  const entries = snapshot?.entries
  if (!Array.isArray(entries) || entries.length === 0 || !roster) return EMPTY_INDEX
  const byBot = {}
  const byRoom = {}
  const byExternalThread = {}
  const byRef = {}
  const inboxItems = []
  let totalCount = 0

  for (const item of entries) {
    const owner = resolveExtensionRequestOwner(item, roster)
    if (!owner) continue
    totalCount += 1
    byRef[item.uid] = item
    const baseInbox = {
      id: `extension:${item.uid}`,
      kind: 'extension',
      group: 'decide',
      ref: item.uid,
      at: Number.isFinite(item.at) ? item.at : 0,
      ...(nonEmpty(item.sessionId) ? { sessionId: nonEmpty(item.sessionId) } : {}),
      text: nonEmpty(item.detail) || nonEmpty(item.title),
    }
    if (owner.kind === 'bot') {
      ;(byBot[owner.botId] ??= []).push(item)
      inboxItems.push({ ...baseInbox, botId: owner.botId })
    } else if (owner.kind === 'room') {
      ;(byRoom[owner.roomId] ??= []).push(item)
      inboxItems.push({ ...baseInbox, roomId: owner.roomId })
    } else if (owner.kind === 'external-thread') {
      ;(byExternalThread[owner.threadId] ??= []).push(item)
      const tr = Array.isArray(roster.externalThreads)
        ? roster.externalThreads.find(x => x && x.botId === owner.botId && x.threadId === owner.threadId)
        : null
      inboxItems.push({
        ...baseInbox,
        botId: owner.botId,
        externalContext: {
          rootBotId: owner.botId,
          threadId: owner.threadId,
          threadKey: tr?.threadKey ?? '',
          callerName: tr?.callerName ?? tr?.callerId ?? '',
          isSubDelegation: false,
        },
      })
    }
  }
  if (totalCount === 0) return EMPTY_INDEX
  return { byBot, byRoom, byExternalThread, byRef, inboxItems, totalCount, waitLabelFor }
}

export function useExtensionRequestIndex(roster) {
  const snapshot = useExtensionRequestsSnapshot()
  if (!roster || snapshot.entries.length === 0) return EMPTY_INDEX
  const sOwners = roster.sessionOwners
  const eThreads = roster.externalThreads
  const byId = roster.byId
  const roomsById = roster.roomsById
  const rooms = roster.rooms
  if (
    cachedIndexKey
    && cachedIndexKey.snapshot === snapshot
    && cachedIndexKey.sessionOwners === sOwners
    && cachedIndexKey.externalThreads === eThreads
    && cachedIndexKey.byId === byId
    && cachedIndexKey.roomsById === roomsById
    && cachedIndexKey.rooms === rooms
  ) {
    return cachedIndexValue
  }
  const value = buildExtensionRequestIndex(snapshot, roster)
  cachedIndexKey = { snapshot, sessionOwners: sOwners, externalThreads: eThreads, byId, roomsById, rooms }
  cachedIndexValue = value
  return value
}

export function ExtensionRequestCard({ item, readOnly = false }) {
  const [expanded, setExpanded] = useState(false)
  const [busyKey, setBusyKey] = useState(null)
  const [error, setError] = useState('')
  const rows = Array.isArray(item?.rows) ? item.rows : EMPTY_LIST
  const extraRows = Array.isArray(item?.extraRows) ? item.extraRows : EMPTY_LIST
  const actions = Array.isArray(item?.actions) ? item.actions : EMPTY_LIST
  const busy = busyKey !== null

  const buttons = actions.map((action) => ({
    key: action.key,
    label: action.label,
    variant: action.variant === 'primary' ? 'primary' : 'secondary',
    disabled: busy || (readOnly && !action.readOnlySafe) || Boolean(action.disabled),
    onClick: () => {
      if (busy) return
      if (action.isDetails) {
        if (readOnly) {
          setExpanded(v => !v)
          return
        }
        try {
          const result = action.onAction?.()
          if (result === false) {
            setExpanded(v => !v)
          } else if (result && typeof result.then === 'function') {
            setBusyKey(action.key)
            setError('')
            void result
              .then((val) => { if (val === false) setExpanded(v => !v) })
              .catch((err) => { setError(String(err?.message ?? err ?? '')) })
              .finally(() => { setBusyKey(null) })
          }
        } catch (err) {
          setError(String(err?.message ?? err ?? ''))
        }
        return
      }
      if (readOnly || action.disabled) return
      setBusyKey(action.key)
      setError('')
      void Promise.resolve()
        .then(() => action.onAction?.())
        .catch((err) => { setError(String(err?.message ?? err ?? '')) })
        .finally(() => { setBusyKey(null) })
    },
  }))

  return h(DeepView, {
    as: 'div',
    className: 'bt-approval bt-ext-req-card',
    dataAttrs: { 'data-extension-request-card': item.uid },
    role: 'region',
    icon: h('span', { className: 'bt-card-dot', 'data-tone': 'warn', 'aria-hidden': true }),
    title: item.title || '',
    detail: item.detail || '',
    badge: item.badge ? h('span', { className: 'bt-q-badge', 'data-accent': '' }, item.badge) : null,
    busy,
    error,
    buttons,
  },
  (rows.length > 0 || (expanded && extraRows.length > 0))
    ? h('div', { className: 'bt-ext-req-kv' },
        rows.map((row, idx) => h('div', { key: `r:${idx}`, className: 'bt-q-kv-row' },
          h('span', { className: 'bt-q-kv-key' }, row.label),
          h('span', { className: 'bt-q-kv-val' }, row.value))),
        expanded ? extraRows.map((row, idx) => h('div', { key: `e:${idx}`, className: 'bt-q-kv-row' },
          h('span', { className: 'bt-q-kv-key' }, row.label),
          h('span', { className: 'bt-q-kv-val' }, row.value))) : null)
    : null,
  item.note ? h('p', { className: 'bt-approval-review' }, item.note) : null)
}

export function ExtensionRequestTail({ ctx }) {
  const roster = ctx.use.roster(value => value)
  const index = useExtensionRequestIndex(roster)
  if (index.totalCount === 0) return null
  const matched = ctx.isRoom
    ? (index.byRoom[roster?.roomsById?.[ctx.sessionId]?.id ?? ctx.sessionId] ?? EMPTY_LIST)
    : (index.byBot[ctx.botId] ?? EMPTY_LIST)
  if (matched.length === 0) return null
  return matched.map(item => h('div', { key: item.uid, className: 'bt-q-inline' },
    h(ExtensionRequestCard, { item, readOnly: ctx.readOnly })))
}

export function ExternalThreadExtensionRequests({ threadId, roster, readOnly = false }) {
  const index = useExtensionRequestIndex(roster)
  if (!threadId || index.totalCount === 0) return null
  const matched = index.byExternalThread[threadId] ?? EMPTY_LIST
  if (matched.length === 0) return null
  return matched.map(item => h('div', { key: item.uid, className: 'bt-q-inline' },
    h(ExtensionRequestCard, { item, readOnly })))
}

export const EXTENSION_REQUESTS_CSS = `
.bt-ext-req-card .bt-ext-req-kv{background:color-mix(in srgb,var(--bt-hover) 58%,transparent);border:.5px solid var(--bt-line);border-radius:10px;padding:6px 4px;display:flex;flex-direction:column;gap:2px}
`
