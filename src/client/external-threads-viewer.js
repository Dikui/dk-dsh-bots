import { accessErrorText } from './gateway-feedback.js'
// Read-only viewer and main-column pane for isolated external Bot conversations,
// shared between Settings -> External Access, each external Bot's Details drawer,
// the top topic capsule bar, and the main conversation area.
import { createElement as h, Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useOptionKeys as useBlueprintOptionKeys } from '../deep-view/option-keys.js'
import { Dialog } from './ui/dialog.js'
import { DeepView } from './ui/deep-view.js'
import { useOptionKeys } from './ui/deep-view-blocks.js'
import { EmptyState, MiddleEllipsis, SearchInput, StatusAlert, splitMiddleEllipsis } from './ui/controls.js'
import { IslandPanel } from './ui/island.js'
import { PopoverMenu, useAnchoredMenu } from './ui/popover.js'
import { MarkdownText } from './dsh-primitives.js'
import { ArrowUpIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, CloseIcon, PaperclipIcon, RefreshIcon } from './icons.js'
import { BotAvatar } from './mark.js'
import { ToolApprovalCard } from './approval-card.js'
import { externalThreadApprovalsOf } from './approval-match.js'
import { ConfigProposalCard, externalThreadConfigProposalsOf } from './config-proposal-card.js'
import { ExternalThreadExtensionRequests, useExtensionRequestIndex } from './extension-requests.js'
import { externalThreadWaitsOf } from './inbox-summary.js'
import { ExternalQuestionCard } from './questions.js'
import { SecretCard } from './secret-card.js'
import { sendsOnEnter } from './enter-key.js'
import { dateLocale, mdLabels, t } from './i18n.js'

const noop = () => {}
function ExtOptionKeyGuard() {
  const emptyRef = useRef(null)
  useOptionKeys(1, noop, emptyRef)
  useOptionKeys(1, noop, emptyRef)
  useBlueprintOptionKeys(1, noop, emptyRef)
  useBlueprintOptionKeys(1, noop, emptyRef)
  return null
}

export const EXTERNAL_THREAD_STATUS_LABELS = Object.freeze({
  queued: 'Queued',
  running: 'Running',
  delegating: 'Delegating',
  waiting_approval: 'Waiting approval',
  needs_input: 'Needs input',
  paused_verification: 'Paused for verification',
  stopping: 'Stopping',
  completed: 'Completed',
  failed: 'Failed',
  stopped: 'Stopped',
})

const ACTIVE_STATUS_SET = new Set([
  'queued',
  'running',
  'delegating',
  'waiting_approval',
  'needs_input',
  'paused_verification',
  'stopping',
])

const WARN_STATUS_SET = new Set([
  'waiting_approval',
  'needs_input',
  'paused_verification',
])

export const isActiveExternalStatus = status => ACTIVE_STATUS_SET.has(String(status ?? '').trim())

export function isExternalThreadWaiting(tr, { roster, botId, approvals = null, extIndex = null } = {}) {
  if (!tr || tr.archivedAt != null) return false
  if (WARN_STATUS_SET.has(String(tr.status ?? '').trim())) return true
  const tid = typeof tr.threadId === 'string' ? tr.threadId.trim() : ''
  if (tid === '') return false
  if (externalThreadWaitsOf(roster, botId, tid).any) return true
  if (Array.isArray(approvals) && externalThreadApprovalsOf(approvals, botId, tid).length > 0) return true
  if (externalThreadConfigProposalsOf(roster, botId, tid).length > 0) return true
  if (roster?.externalQuestions != null && Object.hasOwn(roster.externalQuestions, tid) && Boolean(roster.externalQuestions[tid])) return true
  if ((extIndex?.byExternalThread?.[tid]?.length ?? 0) > 0) return true
  return false
}

export function isExternalThreadRunning(tr, opts) {
  return Boolean(tr && tr.archivedAt == null && !isExternalThreadWaiting(tr, opts) && isActiveExternalStatus(tr.status))
}

export function summarizeBotExternalThreads(botId, { roster, extIndex = null, approvalThreadIds = null } = {}) {
  if (!botId) return { waitCount: 0, runningCount: 0 }
  const approvalSet = Array.isArray(approvalThreadIds) && approvalThreadIds.length > 0
    ? new Set(approvalThreadIds.map(id => (typeof id === 'string' ? id.trim() : '')).filter(Boolean))
    : null
  const knownThreadIds = new Set()
  let waitCount = 0
  let runningCount = 0
  const list = Array.isArray(roster?.externalThreads) ? roster.externalThreads : []
  for (const tr of list) {
    if (!tr || tr.botId !== botId) continue
    const tid = typeof tr.threadId === 'string' ? tr.threadId.trim() : ''
    if (tid !== '') knownThreadIds.add(tid)
    if (tr.archivedAt != null) continue
    const waiting = (tid !== '' && Boolean(approvalSet?.has(tid)))
      || isExternalThreadWaiting(tr, { roster, botId, extIndex })
    if (waiting) waitCount += 1
    else if (isActiveExternalStatus(tr.status)) runningCount += 1
  }
  if (approvalSet) {
    for (const tid of approvalSet) {
      if (!knownThreadIds.has(tid)) waitCount += 1
    }
  }
  return { waitCount, runningCount }
}

const POLL_INTERVAL_MS = 3000
const PAGE_LIMIT = 50
const MAX_EXTERNAL_ATTACHMENTS = 10

function formatBytes(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round((n / 1024) * 10) / 10} KB`
  return `${Math.round((n / (1024 * 1024)) * 10) / 10} MB`
}

function revokePreviewUrl(url) {
  if (url && typeof URL?.revokeObjectURL === 'function') {
    try { URL.revokeObjectURL(url) } catch { /* ignore */ }
  }
}

function externalComposerErrorText(failure) {
  if (failure?.code === 'bot/refused' && typeof failure?.message === 'string' && failure.message.trim() !== '') {
    return failure.message
  }
  return accessErrorText(failure)
}

const useEmptyWork = selector => selector({ approvals: [] })

const normalizePreview = raw => String(raw ?? '').replace(/\s+/g, ' ').trim()

const queryTermsOf = query => [...new Set(String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean))]

function highlightMatch(text, terms) {
  const source = String(text ?? '')
  if (!terms || terms.length === 0) return source
  const pattern = new RegExp(`(${terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'giu')
  const parts = source.split(pattern)
  if (parts.length === 1) return source
  return parts.map((part, idx) => (idx % 2 === 1 ? h('mark', { key: idx }, part) : part))
}

function renderKeyEllipsis(raw, terms) {
  const text = String(raw ?? '')
  if (!terms || terms.length === 0) return h(MiddleEllipsis, { text, kind: 'id', title: text })
  const { head, tail } = splitMiddleEllipsis(text, { kind: 'id' })
  if (tail === '') return h('span', { className: 'bt-mid-ellipsis', title: text }, highlightMatch(text, terms))
  return h('span', { className: 'bt-mid-ellipsis', title: text },
    h('span', { className: 'bt-mid-head' }, highlightMatch(head, terms)),
    h('span', { className: 'bt-mid-tail' }, highlightMatch(tail, terms)))
}

export function buildExternalThreadEntries(botId, { roster, approvals = null, extIndex = null } = {}) {
  const list = Array.isArray(roster?.externalThreads) ? roster.externalThreads : []
  const entries = []
  let activeTotal = 0
  let waitCount = 0
  let runCount = 0
  let archivedCount = 0

  if (!botId) {
    return { entries, total: 0, activeTotal: 0, waitCount: 0, runCount: 0, archivedCount: 0, callers: [] }
  }

  for (const tr of list) {
    if (!tr || tr.botId !== botId) continue
    const threadId = typeof tr.threadId === 'string' ? tr.threadId.trim() : ''
    if (!threadId) continue
    const archived = tr.archivedAt != null
    const waiting = !archived && isExternalThreadWaiting(tr, { roster, botId, approvals, extIndex })
    const running = !archived && !waiting && isActiveExternalStatus(tr.status)
    const statusKey = String(tr.status ?? '').trim()
    const failed = !archived && !waiting && !running && statusKey === 'failed'
    const callerId = String(tr.callerId ?? '').trim()
    const caller = String(tr.callerName || tr.callerId || '').trim()
    const key = String(tr.threadKey || threadId).trim()
    const statusLabel = archived
      ? t('Archived')
      : (statusKey ? t(EXTERNAL_THREAD_STATUS_LABELS[statusKey] ?? statusKey) : '')
    const preview = normalizePreview(tr.preview || roster?.externalQuestions?.[threadId]?.question || '')
    const updatedAt = Number.isFinite(tr.updatedAt) ? tr.updatedAt : 0
    if (archived) {
      archivedCount += 1
    } else {
      activeTotal += 1
      if (waiting) waitCount += 1
      else if (running) runCount += 1
    }
    entries.push({
      thread: tr,
      threadId,
      caller,
      callerId,
      key,
      statusKey,
      statusLabel,
      preview,
      updatedAt,
      archived,
      waiting,
      running,
      failed,
    })
  }

  const rankOf = entry => (entry.archived ? 3 : entry.waiting ? 0 : entry.running ? 1 : 2)
  entries.sort((a, b) => {
    const diff = rankOf(a) - rankOf(b)
    if (diff !== 0) return diff
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
    return a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0
  })

  const callers = []
  const seenCallers = new Set()
  for (const entry of entries) {
    if (!entry.caller || seenCallers.has(entry.caller)) continue
    seenCallers.add(entry.caller)
    callers.push(entry.caller)
  }

  return { entries, total: entries.length, activeTotal, waitCount, runCount, archivedCount, callers }
}

export function filterExternalThreadEntries(entries, { query = '', statusFilter = 'all', callerFilter = 'all' } = {}) {
  const list = Array.isArray(entries) ? entries : []
  const terms = queryTermsOf(query)
  return list.filter((entry) => {
    if (statusFilter === 'waiting') {
      if (entry.archived || !entry.waiting) return false
    } else if (statusFilter === 'running') {
      if (entry.archived || !entry.running) return false
    } else if (statusFilter === 'archived') {
      if (!entry.archived) return false
    } else if (terms.length === 0 && entry.archived) {
      return false
    }
    if (callerFilter && callerFilter !== 'all' && entry.caller !== callerFilter) return false
    if (terms.length > 0) {
      const hay = [
        entry.caller,
        entry.callerId,
        entry.key,
        entry.threadId,
        entry.statusLabel,
        entry.statusKey,
        entry.preview,
      ].join(' ').toLowerCase()
      if (!terms.every(term => hay.includes(term))) return false
    }
    return true
  })
}

const dotClassOf = entry => (
  entry.archived ? 'bt-ext-topic-dot bt-ext-topic-dot-idle'
    : entry.waiting ? 'bt-ext-topic-dot bt-ext-topic-dot-warn'
      : entry.running ? 'bt-ext-topic-dot bt-ext-topic-dot-run'
        : entry.failed ? 'bt-ext-topic-dot bt-ext-topic-dot-fail'
          : 'bt-ext-topic-dot bt-ext-topic-dot-idle'
)

export function ExternalThreadsPicker({
  bot,
  roster,
  activeThreadId = null,
  actions,
  useWork,
  onClose = null,
  initialFilter = null,
  showMainLink = false,
}) {
  const useReadWork = useWork ?? useEmptyWork
  const approvals = useReadWork(w => w?.approvals)
  const extIndex = useExtensionRequestIndex(roster)
  const summary = useMemo(
    () => buildExternalThreadEntries(bot?.id, { roster, approvals, extIndex }),
    [bot?.id, roster, approvals, extIndex],
  )
  const activeEntry = useMemo(
    () => (activeThreadId ? summary.entries.find(e => e.threadId === activeThreadId) ?? null : null),
    [summary.entries, activeThreadId],
  )
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState(() => initialFilter ?? (activeEntry?.archived ? 'archived' : 'all'))
  const [callerFilter, setCallerFilter] = useState('all')
  const [cursor, setCursor] = useState(0)

  useEffect(() => {
    if (activeEntry?.archived) setStatusFilter('archived')
  }, [activeThreadId, activeEntry?.archived])

  const terms = useMemo(() => queryTermsOf(query), [query])
  const filtered = useMemo(
    () => filterExternalThreadEntries(summary.entries, { query, statusFilter, callerFilter }),
    [summary.entries, query, statusFilter, callerFilter],
  )
  const groups = useMemo(() => [
    { key: 'waiting', label: t('Waiting'), items: filtered.filter(e => !e.archived && e.waiting) },
    { key: 'running', label: t('Running'), items: filtered.filter(e => !e.archived && e.running) },
    { key: 'other', label: t('Other sessions'), items: filtered.filter(e => !e.archived && !e.waiting && !e.running) },
    { key: 'archived', label: t('Archived'), items: filtered.filter(e => e.archived) },
  ].filter(g => g.items.length > 0), [filtered])
  const flatItems = useMemo(() => groups.flatMap(g => g.items), [groups])
  const clampedCursor = flatItems.length > 0 ? Math.min(cursor, flatItems.length - 1) : 0

  if (!bot || summary.entries.length === 0) return null

  const openEntry = (entry) => {
    actions?.openExternalThread?.(bot.id, entry.threadId)
    onClose?.()
  }
  const openMain = () => {
    actions?.closeExternalThread?.()
    actions?.openSession?.(bot.id)
    onClose?.()
  }
  const onSearchKeyDown = (event) => {
    if (event.nativeEvent?.isComposing || event.keyCode === 229) return
    if (event.key === 'ArrowDown' && flatItems.length > 0) {
      event.preventDefault()
      setCursor((clampedCursor + 1) % flatItems.length)
    } else if (event.key === 'ArrowUp' && flatItems.length > 0) {
      event.preventDefault()
      setCursor((clampedCursor - 1 + flatItems.length) % flatItems.length)
    } else if (event.key === 'Enter' && flatItems[clampedCursor]) {
      event.preventDefault()
      openEntry(flatItems[clampedCursor])
    }
  }

  const filterPills = [
    { id: 'all', label: t('All'), count: summary.activeTotal, show: true },
    { id: 'waiting', label: t('Waiting'), count: summary.waitCount, show: summary.waitCount > 0 || statusFilter === 'waiting' },
    { id: 'running', label: t('Running'), count: summary.runCount, show: summary.runCount > 0 || statusFilter === 'running' },
    { id: 'archived', label: t('Archived'), count: summary.archivedCount, show: summary.archivedCount > 0 || statusFilter === 'archived' },
  ].filter(pill => pill.show)

  let renderIndex = 0
  return h('div', { className: 'bt-ext-picker', 'data-ext-picker': '' },
    h('div', { className: 'bt-ext-picker-head' },
      h(SearchInput, {
        value: query,
        onChange: (value) => { setQuery(value); setCursor(0) },
        onKeyDown: onSearchKeyDown,
        placeholder: t('Search caller, key, status, or preview…'),
        label: t('External conversations'),
        className: 'bt-ext-picker-search',
        autoFocus: true,
      }),
      h('div', { className: 'bt-ext-filters', role: 'group', 'aria-label': t('External conversations') },
        filterPills.map(pill => h('button', {
          key: pill.id,
          type: 'button',
          className: 'bt-ext-filter',
          'data-ext-filter': pill.id,
          'aria-pressed': statusFilter === pill.id,
          onClick: () => { setStatusFilter(pill.id); setCursor(0) },
        }, `${pill.label} ${pill.count}`))),
      summary.callers.length > 1
        ? h('div', { className: 'bt-ext-callers', role: 'group', 'aria-label': t('All callers') },
            h('button', {
              type: 'button',
              className: 'bt-ext-caller-pill',
              'data-ext-caller': 'all',
              'aria-pressed': callerFilter === 'all',
              onClick: () => { setCallerFilter('all'); setCursor(0) },
            }, t('All callers')),
            summary.callers.map(caller => h('button', {
              key: caller,
              type: 'button',
              className: 'bt-ext-caller-pill',
              'data-ext-caller': caller,
              'aria-pressed': callerFilter === caller,
              onClick: () => { setCallerFilter(prev => (prev === caller ? 'all' : caller)); setCursor(0) },
            }, caller)))
        : null),
    h('div', { className: 'bt-ext-picker-list' },
      showMainLink
        ? h('button', {
            type: 'button',
            className: 'bt-ext-item bt-ext-item-main',
            'data-ext-topic': 'main',
            'aria-pressed': activeThreadId === null,
            onClick: openMain,
          },
          h('span', { className: 'bt-ext-item-main-label' }, t('Main chat')))
        : null,
      groups.length === 0
        ? h(EmptyState, { className: 'bt-ext-picker-empty' }, t('No matching external conversations.'))
        : groups.map(group => h('div', { key: group.key, className: 'bt-ext-group' },
            groups.length >= 2
              ? h('div', { className: 'bt-ext-group-label' }, `${group.label} · ${group.items.length}`)
              : null,
            group.items.map((entry) => {
              const idx = renderIndex++
              const stamp = formatTimestamp(entry.updatedAt)
              const statusTone = entry.waiting ? 'warn' : entry.running ? 'run' : entry.failed ? 'fail' : undefined
              return h('button', {
                key: entry.threadId,
                type: 'button',
                className: 'bt-ext-item',
                'data-ext-topic': entry.threadId,
                'aria-pressed': activeThreadId === entry.threadId,
                'data-cursor': idx === clampedCursor || undefined,
                'data-archived': entry.archived || undefined,
                onClick: () => openEntry(entry),
              },
              h('span', { className: 'bt-ext-item-top' },
                h('span', { className: dotClassOf(entry), 'aria-hidden': true }),
                entry.caller ? h('span', { className: 'bt-ext-item-caller' }, highlightMatch(entry.caller, terms)) : null,
                entry.caller ? h('span', { className: 'bt-ext-item-sep', 'aria-hidden': true }, '·') : null,
                h('span', { className: 'bt-ext-item-key' }, renderKeyEllipsis(entry.key, terms)),
                stamp ? h('span', { className: 'bt-ext-item-time' }, stamp) : null),
              entry.preview
                ? h('span', { className: 'bt-ext-item-preview' }, highlightMatch(entry.preview, terms))
                : null,
              entry.statusLabel
                ? h('span', { className: 'bt-ext-item-meta' },
                    h('span', { className: 'bt-ext-item-status', 'data-tone': statusTone }, highlightMatch(entry.statusLabel, terms)))
                : null)
            })))),
    h('div', { className: 'bt-ext-picker-foot' },
      h('span', null, t('{shown} of {total}', { shown: filtered.length, total: summary.total }))))
}

export function ExternalThreadsIslandChip({ bot, roster, open = false, onToggle, useWork }) {
  const useReadWork = useWork ?? useEmptyWork
  const approvals = useReadWork(w => w?.approvals)
  const extIndex = useExtensionRequestIndex(roster)
  const summary = useMemo(
    () => buildExternalThreadEntries(bot?.id, { roster, approvals, extIndex }),
    [bot?.id, roster, approvals, extIndex],
  )
  if (!bot || summary.total === 0) return null
  const displayTotal = summary.activeTotal > 0 ? summary.activeTotal : summary.archivedCount
  const tone = summary.waitCount > 0 ? 'warn' : summary.runCount > 0 ? 'run' : 'idle'
  const label = summary.waitCount > 0
    ? t('{wait} waiting · {total}', { wait: summary.waitCount, total: displayTotal })
    : summary.runCount > 0
      ? t('{running} running · {total}', { running: summary.runCount, total: displayTotal })
      : t('External · {count}', { count: displayTotal })
  return h(Fragment, null,
    h('span', { className: 'bt-ext-chip-sep', 'aria-hidden': true }),
    h('button', {
      type: 'button',
      className: 'bt-island-chip bt-ext-island-chip',
      'data-ext-threads-trigger': '',
      'data-tone': tone,
      'aria-expanded': open,
      'aria-label': `${t('External conversations')}: ${label}`,
      onClick: onToggle,
    },
    tone === 'warn' || tone === 'run'
      ? h('span', { className: 'bt-island-chip-dot', 'aria-hidden': true })
      : null,
    h('span', { className: 'bt-ext-island-chip-lbl' }, label),
    h('span', { className: 'bt-ext-chev', 'aria-hidden': true }, h(ChevronDownIcon))))
}

export function ExternalThreadsIslandPanel({ bot, roster, actions, useWork, onClose }) {
  return h(IslandPanel, {
    label: t('External conversations'),
    className: 'bt-ext-island-panel',
  },
  h(ExternalThreadsPicker, {
    bot,
    roster,
    activeThreadId: null,
    actions,
    useWork,
    onClose,
  }))
}

export function ExternalThreadSwitcher({ bot, roster, activeThreadId = null, actions, useWork }) {
  const useReadWork = useWork ?? useEmptyWork
  const approvals = useReadWork(w => w?.approvals)
  const extIndex = useExtensionRequestIndex(roster)
  const menu = useAnchoredMenu(420, 'left')
  const summary = useMemo(
    () => buildExternalThreadEntries(bot?.id, { roster, approvals, extIndex }),
    [bot?.id, roster, approvals, extIndex],
  )
  if (!bot || summary.total === 0) return null
  const activeEntry = activeThreadId ? summary.entries.find(e => e.threadId === activeThreadId) ?? null : null
  const displayTotal = summary.activeTotal > 0 ? summary.activeTotal : summary.archivedCount
  const summaryDot = summary.waitCount > 0 ? 'bt-ext-topic-dot bt-ext-topic-dot-warn'
    : summary.runCount > 0 ? 'bt-ext-topic-dot bt-ext-topic-dot-run'
      : null
  return h(Fragment, null,
    h('button', {
      ref: menu.button,
      type: 'button',
      className: 'bt-ext-switcher',
      'data-ext-threads-trigger': '',
      'aria-haspopup': 'true',
      'aria-expanded': menu.isOpen,
      'aria-label': t('Switch external conversation'),
      onClick: () => (menu.isOpen ? menu.close() : menu.open()),
    },
    h(BotAvatar, { bot, size: 22, badge: false, live: false }),
    activeEntry
      ? h('span', { className: dotClassOf(activeEntry), 'aria-hidden': true })
      : summaryDot ? h('span', { className: summaryDot, 'aria-hidden': true }) : null,
    activeEntry
      ? h('span', { className: 'bt-ext-switcher-copy' },
          activeEntry.caller ? h('span', { className: 'bt-ext-switcher-caller' }, activeEntry.caller) : null,
          activeEntry.caller ? h('span', { className: 'bt-ext-item-sep', 'aria-hidden': true }, '·') : null,
          h('span', { className: 'bt-ext-switcher-key' }, h(MiddleEllipsis, { text: activeEntry.key, kind: 'id', title: activeEntry.key })))
      : h('span', { className: 'bt-ext-switcher-caller' }, t('External · {count}', { count: displayTotal })),
    summary.total > 1 ? h('span', { className: 'bt-ext-switcher-count' }, String(displayTotal)) : null,
    h('span', { className: 'bt-ext-chev', 'aria-hidden': true }, h(ChevronDownIcon))),
    menu.shownPlace
      ? h(PopoverMenu, {
          menuRef: menu.menu,
          place: menu.shownPlace,
          leaving: menu.leaving,
          label: t('External conversations'),
          role: 'region',
          className: 'bt-ext-popover',
        },
        h(ExternalThreadsPicker, {
          bot,
          roster,
          activeThreadId,
          actions,
          useWork,
          showMainLink: true,
          onClose: menu.close,
        }))
      : null)
}

export function ExternalTopicBar({ bot, roster, activeThreadId = null, actions, useWork }) {
  return h(ExternalThreadSwitcher, { bot, roster, activeThreadId, actions, useWork })
}

export function ExternalThreadPane({ bot, threadId, paneLeft = 0, modal = true, roster, actions, useWork, readOnly = false }) {
  const threadMeta = useMemo(() => {
    const list = Array.isArray(roster?.externalThreads) ? roster.externalThreads : []
    return list.find(tr => tr && tr.botId === bot?.id && tr.threadId === threadId) ?? null
  }, [roster?.externalThreads, bot?.id, threadId])
  const [items, setItems] = useState([])
  const [cursor, setCursor] = useState(null)
  const [olderCursor, setOlderCursor] = useState(null)
  const [hasOlder, setHasOlder] = useState(false)
  const [running, setRunning] = useState(() => isActiveExternalStatus(threadMeta?.status))
  const [loading, setLoading] = useState(true)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const reqSeq = useRef(0)
  const cursorRef = useRef(null)
  cursorRef.current = cursor

  const useReadWork = useWork ?? useEmptyWork
  const approvals = useReadWork(w => w?.approvals)
  const threadApprovals = externalThreadApprovalsOf(approvals, bot?.id, threadId)
  const threadConfigs = externalThreadConfigProposalsOf(roster, bot?.id, threadId)

  const applyInitial = useCallback((res) => {
    setItems(Array.isArray(res?.items) ? res.items : [])
    const nextCursor = res?.cursor ?? null
    cursorRef.current = nextCursor
    setCursor(nextCursor)
    setOlderCursor(res?.olderCursor ?? null)
    setHasOlder(Boolean(res?.hasOlder))
    setRunning(Boolean(res?.running))
  }, [])

  useEffect(() => {
    if (!bot?.id || !threadId || typeof actions?.readExternalThreadMessages !== 'function') {
      setItems([])
      setCursor(null)
      setOlderCursor(null)
      setHasOlder(false)
      setLoading(false)
      return undefined
    }
    const seq = ++reqSeq.current
    setItems([])
    setCursor(null)
    cursorRef.current = null
    setOlderCursor(null)
    setHasOlder(false)
    setLoading(true)
    setError('')
    let alive = true
    void Promise.resolve(actions.readExternalThreadMessages({
      botId: bot.id,
      threadId,
      limit: PAGE_LIMIT,
      includeTools: true,
    }))
      .then((res) => {
        if (!alive || reqSeq.current !== seq) return
        applyInitial(res)
      })
      .catch((failure) => {
        if (!alive || reqSeq.current !== seq) return
        setError(accessErrorText(failure))
      })
      .finally(() => {
        if (!alive || reqSeq.current !== seq) return
        setLoading(false)
      })
    return () => { alive = false }
  }, [bot?.id, threadId, actions, applyInitial])

  const refresh = useCallback(async ({ full = false } = {}) => {
    if (!bot?.id || !threadId || typeof actions?.readExternalThreadMessages !== 'function') return
    const seq = ++reqSeq.current
    const activeCursor = full ? null : cursorRef.current
    setRefreshing(true)
    setError('')
    try {
      const res = await actions.readExternalThreadMessages({
        botId: bot.id,
        threadId,
        ...(activeCursor ? { cursor: activeCursor } : {}),
        limit: PAGE_LIMIT,
        includeTools: true,
      })
      if (reqSeq.current !== seq) return
      if (activeCursor) {
        const nextItems = Array.isArray(res?.items) ? res.items : []
        if (nextItems.length > 0) setItems(prev => mergeItems(prev, nextItems, false))
        const nextCursor = res?.cursor ?? activeCursor
        cursorRef.current = nextCursor
        setCursor(nextCursor)
        setRunning(Boolean(res?.running))
      } else {
        applyInitial(res)
      }
    } catch (failure) {
      if (reqSeq.current !== seq) return
      setError(accessErrorText(failure))
    } finally {
      if (reqSeq.current === seq) setRefreshing(false)
    }
  }, [bot?.id, threadId, actions, applyInitial])

  const loadOlder = useCallback(async () => {
    if (!bot?.id || !threadId || !olderCursor || loadingOlder || typeof actions?.readExternalThreadMessages !== 'function') return
    const seq = ++reqSeq.current
    setLoadingOlder(true)
    setError('')
    try {
      const res = await actions.readExternalThreadMessages({
        botId: bot.id,
        threadId,
        before: olderCursor,
        limit: PAGE_LIMIT,
        includeTools: true,
      })
      if (reqSeq.current !== seq) return
      const nextItems = Array.isArray(res?.items) ? res.items : []
      setItems(prev => mergeItems(prev, nextItems, true))
      setOlderCursor(res?.olderCursor ?? null)
      setHasOlder(Boolean(res?.hasOlder))
      setRunning(Boolean(res?.running))
    } catch (failure) {
      if (reqSeq.current !== seq) return
      setError(accessErrorText(failure))
    } finally {
      if (reqSeq.current === seq) setLoadingOlder(false)
    }
  }, [bot?.id, threadId, olderCursor, loadingOlder, actions])

  const isLive = running || isActiveExternalStatus(threadMeta?.status)
  const metaWakeRef = useRef(null)
  useEffect(() => {
    const sig = `${threadMeta?.status ?? ''}:${threadMeta?.updatedAt ?? 0}`
    if (metaWakeRef.current === null || metaWakeRef.current.threadId !== threadId) {
      metaWakeRef.current = { threadId, sig }
      return
    }
    if (metaWakeRef.current.sig !== sig) {
      metaWakeRef.current = { threadId, sig }
      if (!loading && !refreshing && typeof actions?.readExternalThreadMessages === 'function') {
        void refresh()
      }
    }
  }, [threadId, threadMeta?.status, threadMeta?.updatedAt, loading, refreshing, actions, refresh])

  useEffect(() => {
    if (!bot?.id || !threadId || !isLive || typeof actions?.readExternalThreadMessages !== 'function') return undefined
    const timer = setInterval(() => {
      void refresh()
    }, POLL_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [bot?.id, threadId, isLive, actions, refresh])

  const extIndex = useExtensionRequestIndex(roster)
  const hasThreadExtReqs = (extIndex.byExternalThread[threadId]?.length ?? 0) > 0
  const threadQuestion = roster?.externalQuestions?.[threadId] ?? null
  const threadSessionIds = useMemo(() => {
    const ids = new Set()
    if (typeof threadMeta?.sessionId === 'string' && threadMeta.sessionId.trim() !== '') {
      ids.add(threadMeta.sessionId.trim())
    }
    if (Array.isArray(threadMeta?.segmentSessionIds)) {
      for (const sid of threadMeta.segmentSessionIds) {
        if (typeof sid === 'string' && sid.trim() !== '') ids.add(sid.trim())
      }
    }
    return ids
  }, [threadMeta?.sessionId, threadMeta?.segmentSessionIds])
  const threadSecrets = useMemo(() => (
    (roster?.secretRequests?.[bot?.id] ?? []).filter(req => (
      req
      && (req.status === 'pending' || req.answerPending === true)
      && typeof req.sessionId === 'string'
      && threadSessionIds.has(req.sessionId)
    ))
  ), [roster?.secretRequests, bot?.id, threadSessionIds])

  const [pauseBusy, setPauseBusy] = useState(false)
  const [pauseError, setPauseError] = useState('')
  const [draft, setDraft] = useState('')
  const [attachments, setAttachments] = useState([])
  const [sending, setSending] = useState(false)
  const [composeError, setComposeError] = useState('')
  const [dragOver, setDragOver] = useState(false)
  const textareaRef = useRef(null)
  const fileInputRef = useRef(null)
  const attachmentsRef = useRef(attachments)
  attachmentsRef.current = attachments
  const activeThreadRef = useRef(threadId)
  activeThreadRef.current = threadId
  const attSeqRef = useRef(0)
  const uploadControllersRef = useRef(new Map())

  const clearAttachments = useCallback((list) => {
    for (const item of Array.isArray(list) ? list : []) revokePreviewUrl(item?.previewUrl)
  }, [])

  const abortAllUploads = useCallback(() => {
    for (const controller of uploadControllersRef.current.values()) {
      try { controller.abort() } catch { /* ignore */ }
    }
    uploadControllersRef.current.clear()
  }, [])

  useEffect(() => () => {
    abortAllUploads()
    clearAttachments(attachmentsRef.current)
    attachmentsRef.current = []
  }, [abortAllUploads, clearAttachments])

  useEffect(() => {
    abortAllUploads()
    clearAttachments(attachmentsRef.current)
    attachmentsRef.current = []
    setAttachments([])
    setDraft('')
    setComposeError('')
    setSending(false)
    setDragOver(false)
    setPauseBusy(false)
    setPauseError('')
    if (textareaRef.current?.style) textareaRef.current.style.height = ''
  }, [threadId, bot?.id, abortAllUploads, clearAttachments])

  const resizeTextarea = useCallback((el) => {
    if (!el?.style) return
    el.style.height = 'auto'
    const nextH = Math.min(160, Math.max(24, el.scrollHeight || 24))
    el.style.height = `${nextH}px`
  }, [])

  const canUpload = typeof actions?.uploadExternalAttachment === 'function'
  const enqueueFiles = useCallback((rawFiles) => {
    const incoming = Array.from(rawFiles ?? []).filter(Boolean)
    if (incoming.length === 0 || !canUpload || sending) return
    const currentCount = attachmentsRef.current.length
    const room = MAX_EXTERNAL_ATTACHMENTS - currentCount
    if (room <= 0) {
      setComposeError(t('Too many attachments (max 10)'))
      return
    }
    const accepted = incoming.slice(0, room)
    setComposeError(incoming.length > room ? t('Too many attachments (max 10)') : '')
    const ownerThreadId = threadId
    const newItems = accepted.map((file) => {
      const localId = `ext-att-${++attSeqRef.current}`
      const isImage = typeof file?.type === 'string' && file.type.startsWith('image/')
      const previewUrl = isImage && typeof URL?.createObjectURL === 'function'
        ? (() => { try { return URL.createObjectURL(file) } catch { return null } })()
        : null
      return {
        localId,
        name: file?.name || (isImage ? 'image.png' : 'file'),
        size: Number(file?.size ?? 0),
        isImage,
        previewUrl,
        status: 'uploading',
        serverId: null,
        kind: isImage ? 'image' : 'file',
        error: '',
        file,
      }
    })
    const addedEntries = newItems.map(({ file: _file, ...rest }) => rest)
    const nextList = [...attachmentsRef.current, ...addedEntries]
    attachmentsRef.current = nextList
    setAttachments(nextList)
    for (const item of newItems) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      if (controller) uploadControllersRef.current.set(item.localId, controller)
      void Promise.resolve(actions.uploadExternalAttachment(item.file, controller?.signal))
        .then((res) => {
          if (controller?.signal?.aborted || activeThreadRef.current !== ownerThreadId) return
          const serverId = typeof res === 'string' ? res : res?.id
          const resolvedKind = res && typeof res === 'object' && res.kind === 'image' ? 'image' : (res && typeof res === 'object' && res.kind === 'file' ? 'file' : item.kind)
          if (!serverId) throw new Error(t('Upload failed'))
          const updated = attachmentsRef.current.map(entry => (entry.localId === item.localId
            ? { ...entry, status: 'ready', serverId, kind: resolvedKind, error: '' }
            : entry))
          attachmentsRef.current = updated
          setAttachments(updated)
        })
        .catch((failure) => {
          if (failure?.name === 'AbortError' || controller?.signal?.aborted || activeThreadRef.current !== ownerThreadId) return
          const updated = attachmentsRef.current.map(entry => (entry.localId === item.localId
            ? { ...entry, status: 'error', error: externalComposerErrorText(failure) || t('Upload failed') }
            : entry))
          attachmentsRef.current = updated
          setAttachments(updated)
        })
        .finally(() => {
          if (controller && uploadControllersRef.current.get(item.localId) === controller) {
            uploadControllersRef.current.delete(item.localId)
          }
        })
    }
  }, [actions, canUpload, sending, threadId])

  const removeAttachment = useCallback((localId) => {
    const controller = uploadControllersRef.current.get(localId)
    if (controller) {
      uploadControllersRef.current.delete(localId)
      try { controller.abort() } catch { /* ignore */ }
    }
    const prev = attachmentsRef.current
    const target = prev.find(entry => entry.localId === localId)
    if (target) revokePreviewUrl(target.previewUrl)
    const next = prev.filter(entry => entry.localId !== localId)
    attachmentsRef.current = next
    setAttachments(next)
    setComposeError('')
  }, [])

  const canCompose = Boolean(
    bot
    && threadId
    && !readOnly
    && threadMeta?.archivedAt == null
    && bot.externalAccess === true
    && typeof actions?.sendExternalThreadMessage === 'function',
  )
  const hasUploading = attachments.some(entry => entry.status === 'uploading')
  const hasUploadError = attachments.some(entry => entry.status === 'error')
  const readyAttachments = attachments.filter(entry => entry.status === 'ready' && entry.serverId)
  const enterToSend = sendsOnEnter(roster?.prefs)
  const canSubmit = canCompose && !threadQuestion && !isLive && !sending && !hasUploading && !hasUploadError && (draft.trim() !== '' || readyAttachments.length > 0)

  const submitFollowup = useCallback(async () => {
    if (!canSubmit) return
    const textToSend = draft.trim()
    const imageIds = readyAttachments.filter(entry => entry.kind === 'image').map(entry => entry.serverId)
    const fileIds = readyAttachments.filter(entry => entry.kind !== 'image').map(entry => entry.serverId)
    const ownerThreadId = threadId
    setSending(true)
    setComposeError('')
    try {
      await actions.sendExternalThreadMessage({
        botId: bot.id,
        threadId,
        text: textToSend,
        images: imageIds,
        files: fileIds,
      })
      if (activeThreadRef.current !== ownerThreadId) return
      clearAttachments(attachmentsRef.current)
      attachmentsRef.current = []
      setAttachments([])
      setDraft('')
      if (textareaRef.current?.style) textareaRef.current.style.height = ''
      setRunning(true)
      void refresh()
    } catch (failure) {
      if (activeThreadRef.current !== ownerThreadId) return
      setComposeError(externalComposerErrorText(failure))
    } finally {
      if (activeThreadRef.current === ownerThreadId) setSending(false)
    }
  }, [canSubmit, draft, readyAttachments, actions, bot?.id, threadId, clearAttachments, refresh])

  if (!bot || !threadId) return null

  const caller = threadMeta?.callerName || threadMeta?.callerId || ''
  const threadKey = threadMeta?.threadKey || threadId
  const statusKey = String(threadMeta?.status ?? (running ? 'running' : '')).trim()
  const pausedWorkId = statusKey === 'paused_verification'
    && typeof threadMeta?.rootWorkId === 'string'
    && threadMeta.rootWorkId.trim() !== ''
    ? threadMeta.rootWorkId.trim()
    : null
  const activeRootWorkId = isLive && statusKey !== 'stopping' && statusKey !== 'paused_verification'
    ? ((typeof threadMeta?.rootWorkId === 'string' && threadMeta.rootWorkId.trim() !== '' ? threadMeta.rootWorkId.trim() : '')
      || (typeof threadQuestion?.rootWorkId === 'string' && threadQuestion.rootWorkId.trim() !== '' ? threadQuestion.rootWorkId.trim() : '')
      || null)
    : null
  const runRootWorkAction = async (workId, fn) => {
    if (!workId || readOnly || pauseBusy || typeof fn !== 'function') return
    const ownerThreadId = threadId
    setPauseBusy(true)
    setPauseError('')
    try {
      await fn(workId)
      if (activeThreadRef.current !== ownerThreadId) return
      void refresh({ full: true })
    } catch (failure) {
      if (activeThreadRef.current !== ownerThreadId) return
      setPauseError(accessErrorText(failure))
    } finally {
      if (activeThreadRef.current === ownerThreadId) setPauseBusy(false)
    }
  }
  const runPausedAction = fn => runRootWorkAction(pausedWorkId, fn)
  const titleLabel = [bot.name, [caller, threadKey].filter(Boolean).join(' / ')].filter(Boolean).join(' · ')
  let openQuestionItemIndex = -1
  if (threadQuestion) {
    if (threadQuestion.callId) {
      for (let i = items.length - 1; i >= 0; i -= 1) {
        const item = items[i]
        if (!item) continue
        if (item.kind === 'user' || item.kind === 'bot') break
        if (item.kind === 'question' && item.callId === threadQuestion.callId) {
          openQuestionItemIndex = i
          break
        }
      }
    }
    if (openQuestionItemIndex === -1) {
      const targetText = String(threadQuestion.question ?? '').trim()
      for (let i = items.length - 1; i >= 0; i -= 1) {
        const item = items[i]
        if (!item) continue
        if (item.kind === 'user' || item.kind === 'bot') break
        if (item.kind === 'question' && String(item.text ?? '').trim() === targetText) {
          openQuestionItemIndex = i
          break
        }
      }
    }
  }

  return h('div', {
    className: 'bt-pane bt-ext-pane',
    style: { left: `${paneLeft}px` },
    'data-ext-thread-pane': threadId,
  },
  h(ExtOptionKeyGuard),
  h(Dialog, {
    variant: 'sheet',
    local: true,
    ariaModal: Boolean(modal),
    focusTrap: false,
    label: titleLabel,
    onClose: () => actions?.closeExternalThread?.(),
    className: 'bt-dialog',
  },
    h('div', { className: 'bt-ext-pane-head' },
      h('div', { className: 'bt-ext-pane-title-wrap' },
        h('button', {
          type: 'button',
          className: 'bt-ext-back',
          'data-ext-topic': 'main',
          onClick: () => {
            actions?.closeExternalThread?.()
            actions?.openSession?.(bot.id)
          },
        }, h(ChevronLeftIcon), h('span', null, t('Main chat'))),
        h(ExternalThreadSwitcher, {
          bot,
          roster,
          activeThreadId: threadId,
          actions,
          useWork,
        }),
        h('div', { className: 'bt-ext-pane-tags' },
          h('span', { className: 'bt-tag bt-tag-external' }, t('External')),
          !canCompose ? h('span', { className: 'bt-tag' }, t('Read-only')) : null,
          statusKey ? h('span', {
            className: 'bt-tag',
            'data-tone': WARN_STATUS_SET.has(statusKey) ? 'warn' : undefined,
          }, t(EXTERNAL_THREAD_STATUS_LABELS[statusKey] ?? statusKey)) : null,
          threadMeta?.archivedAt != null ? h('span', { className: 'bt-tag' }, t('Archived')) : null)),
      h('div', { className: 'bt-ext-dialog-actions' },
        !readOnly && activeRootWorkId && typeof actions?.cancelWork === 'function'
          ? h('button', {
              type: 'button',
              className: 'bt-soft bt-soft-sm',
              'data-ext-stop-run': activeRootWorkId,
              disabled: pauseBusy,
              onClick: () => { void runRootWorkAction(activeRootWorkId, actions?.cancelWork) },
            }, t('Stop'))
          : null,
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: loading || refreshing,
          onClick: () => void refresh({ full: true }),
        }, h(RefreshIcon), refreshing ? t('Loading…') : t('Refresh')),
        h('button', {
          type: 'button',
          className: 'bt-icon-btn',
          'aria-label': t('Close'),
          onClick: () => actions?.closeExternalThread?.(),
        }, h(CloseIcon)))),
    h('div', { className: 'bt-dialog-log bt-ext-pane-log', 'data-ext-thread-messages': '' },
      h(StatusAlert, { error: error || (!pausedWorkId ? pauseError : '') }),
      hasOlder ? h('div', { className: 'bt-ext-load-more' },
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          'data-ext-load-earlier': '',
          disabled: loadingOlder,
          onClick: () => void loadOlder(),
        }, loadingOlder ? t('Loading…') : t('Load earlier'))) : null,
      loading && items.length === 0
        ? h('div', { className: 'bt-ext-loading', role: 'status' }, t('Loading…'))
        : items.length === 0 && threadApprovals.length === 0 && threadConfigs.length === 0 && threadSecrets.length === 0 && !pausedWorkId && !threadQuestion && !hasThreadExtReqs
          ? h(EmptyState, null, t('No messages in this external conversation yet.'))
          : items.map((item, idx) => {
              if (idx === openQuestionItemIndex) return null
              const key = itemKey(item)
              const stamp = formatTimestamp(item.time)
              if (item.kind === 'tool') {
                return h('div', { key, className: 'dsb-tool bt-ext-tool', 'data-phase': item.status === 'running' ? 'start' : undefined, 'data-error': item.status === 'failed' ? '' : undefined },
                  h('span', { className: 'dsb-tool-dot', 'aria-hidden': true }),
                  h('span', { className: 'dsb-tool-name' }, item.toolName || t('Tool')),
                  item.summary ? h('span', { className: 'dsb-tool-sum' }, item.summary) : null,
                  stamp ? h('span', { className: 'dsb-tool-meta' }, stamp) : null)
              }
              return renderExternalMessageItem(item, { key, caller, botName: bot.name, stamp })
            }),
      h('div', { className: 'bt-tail' },
        pausedWorkId ? h('div', { key: `paused:${pausedWorkId}`, className: 'bt-q-inline' },
          h(DeepView, {
            as: 'div',
            className: 'bt-approval',
            dataAttrs: { 'data-ext-paused-card': pausedWorkId },
            role: 'region',
            icon: h('span', { className: 'bt-card-dot', 'data-tone': 'warn', 'aria-hidden': true }),
            title: t('Paused for verification'),
            busy: pauseBusy,
            error: pauseError,
            buttons: [
              {
                key: 'stop',
                label: t('Stop'),
                variant: 'secondary',
                disabled: readOnly || pauseBusy || typeof actions?.cancelWork !== 'function',
                onClick: () => { void runPausedAction(actions?.cancelWork) },
              },
              {
                key: 'continue',
                label: t('Continue'),
                variant: 'primary',
                disabled: readOnly || pauseBusy || typeof actions?.resumeWork !== 'function',
                onClick: () => { void runPausedAction(actions?.resumeWork) },
              },
            ],
          })) : null,
        threadConfigs.map(proposal => h('div', { key: `cfg:${proposal.id}:${proposal.version}`, className: 'bt-q-inline' },
          h(ConfigProposalCard, { sessionId: proposal.sessionId ?? bot.sessionId ?? bot.id, bot, proposal, roster, actions, readOnly }))),
        !readOnly ? threadSecrets.map(req => h('div', { key: `sec:${req.id}`, className: 'bt-q-inline' },
          h(SecretCard, { sessionId: req.sessionId, bot, request: req, roster, actions }))) : null,
        threadApprovals.map(approval => h('div', { key: `apv:${approval.id}`, className: 'bt-q-inline' },
          h(ToolApprovalCard, { approval, botName: bot.name, roster, actions, readOnly, shortcuts: !readOnly }))),
        threadQuestion ? h('div', { key: `q:${threadQuestion.waitId}:${threadQuestion.version}`, className: 'bt-q-inline' },
          h(ExternalQuestionCard, {
            question: threadQuestion,
            bot,
            roster,
            actions,
            inline: false,
            enterToSend: sendsOnEnter(roster?.prefs),
            readOnly,
            showOrigin: false,
            onAnswered: () => { void refresh({ full: true }) },
            onStale: () => { void refresh({ full: true }) },
          })) : null,
        h(ExternalThreadExtensionRequests, { threadId, roster, readOnly }))),
    h('div', { className: 'bt-ext-pane-foot' },
      !canCompose
        ? h('div', { className: 'bt-ext-ro-bar' },
            t('Read-only external session · Replies go directly to the caller.'))
        : threadQuestion
          ? h('div', { className: 'bt-ext-ro-bar' },
              t('Answer the open question above to continue.'))
          : h('div', {
              className: 'bt-ext-composer',
              'data-ext-composer': '',
              'data-drag-over': dragOver || undefined,
              onDragOver: (event) => {
                if (!canUpload || sending) return
                const types = Array.from(event.dataTransfer?.types ?? [])
                if (types.includes('Files')) {
                  event.preventDefault()
                  setDragOver(true)
                }
              },
              onDragLeave: (event) => {
                if (!event.currentTarget?.contains?.(event.relatedTarget)) setDragOver(false)
              },
              onDrop: (event) => {
                if (!canUpload || sending) return
                const dropped = event.dataTransfer?.files
                if (dropped && dropped.length > 0) {
                  event.preventDefault()
                  setDragOver(false)
                  enqueueFiles(dropped)
                } else {
                  setDragOver(false)
                }
              },
            },
            composeError ? h(StatusAlert, { error: composeError }) : null,
            attachments.length > 0
              ? h('div', { className: 'bt-ext-attach-list', 'data-ext-attach-list': '' },
                  attachments.map(entry => h('div', {
                    key: entry.localId,
                    className: 'bt-ext-attach-chip',
                    'data-status': entry.status,
                  },
                  entry.previewUrl
                    ? h('img', { className: 'bt-ext-attach-thumb', src: entry.previewUrl, alt: entry.name })
                    : h('span', { className: 'bt-ext-attach-icon', 'aria-hidden': true }, h(PaperclipIcon)),
                  h('span', { className: 'bt-ext-attach-meta' },
                    h('span', { className: 'bt-ext-attach-name', title: entry.name }, entry.name),
                    h('span', { className: 'bt-ext-attach-sub' },
                      entry.status === 'uploading'
                        ? t('Uploading…')
                        : entry.status === 'error'
                          ? (entry.error || t('Upload failed'))
                          : formatBytes(entry.size))),
                  h('button', {
                    type: 'button',
                    className: 'bt-ext-attach-rm',
                    'aria-label': t('Remove attachment'),
                    onClick: () => removeAttachment(entry.localId),
                  }, h(CloseIcon)))))
              : null,
            h('div', { className: 'bt-ext-composer-row' },
              canUpload
                ? h(Fragment, null,
                    h('input', {
                      ref: fileInputRef,
                      type: 'file',
                      multiple: true,
                      hidden: true,
                      'data-ext-file-input': '',
                      onChange: (event) => {
                        const picked = event.target?.files
                        if (picked && picked.length > 0) enqueueFiles(picked)
                        if (event.target) event.target.value = ''
                      },
                    }),
                    h('button', {
                      type: 'button',
                      className: 'bt-ext-composer-btn',
                      'data-ext-attach-btn': '',
                      'aria-label': t('Add files'),
                      title: t('Add files'),
                      disabled: sending || attachments.length >= MAX_EXTERNAL_ATTACHMENTS,
                      onClick: () => fileInputRef.current?.click?.(),
                    }, h(PaperclipIcon)))
                : null,
              h('textarea', {
                ref: textareaRef,
                className: 'bt-ext-composer-input',
                'data-ext-composer-input': '',
                rows: 1,
                value: draft,
                placeholder: isLive ? t('Waiting for reply…') : t('Reply to continue this conversation…'),
                onChange: (event) => {
                  setDraft(event.target.value)
                  if (composeError) setComposeError('')
                  resizeTextarea(event.target)
                },
                onPaste: (event) => {
                  if (!canUpload || sending) return
                  const items = Array.from(event.clipboardData?.items ?? [])
                  const fromItems = items
                    .filter(item => item?.kind === 'file')
                    .map(item => item.getAsFile?.())
                    .filter(Boolean)
                  const fallbackFiles = Array.from(event.clipboardData?.files ?? []).filter(Boolean)
                  const pasted = fromItems.length > 0 ? fromItems : fallbackFiles
                  if (pasted.length > 0) {
                    event.preventDefault()
                    enqueueFiles(pasted)
                  }
                },
                onKeyDown: (event) => {
                  if (event.nativeEvent?.isComposing || event.keyCode === 229) return
                  if (event.key !== 'Enter') return
                  const accel = event.metaKey || event.ctrlKey
                  if ((enterToSend && !event.shiftKey) || (!enterToSend && accel)) {
                    event.preventDefault()
                    if (canSubmit) void submitFollowup()
                  }
                },
              }),
              h('button', {
                type: 'button',
                className: 'bt-ext-send-btn',
                'data-ext-send-btn': '',
                'aria-label': t('Send'),
                title: t('Send'),
                disabled: !canSubmit,
                onClick: () => void submitFollowup(),
              }, h(ArrowUpIcon)))))))
}

function renderExternalMessageItem(item, { key, caller, botName, stamp }) {
  if (item.kind === 'divider') {
    return h('div', { key, className: 'bt-ext-divider' },
      h('span', null, item.text || t('Started a new conversation part')))
  }
  if (item.kind === 'question') {
    const options = Array.isArray(item.options) ? item.options : []
    return h('div', { key, className: 'bt-ext-msg bt-ext-msg-question', 'data-ext-msg': 'question' },
      h('div', { className: 'bt-ext-msg-head' },
        h('span', { className: 'bt-ext-msg-role' }, t('Asked external caller')),
        stamp ? h('span', { className: 'bt-ext-msg-time' }, stamp) : null),
      h('div', { className: 'bt-ext-msg-text' }, item.text),
      item.detail ? h('div', { className: 'bt-set-hint' }, item.detail) : null,
      options.length > 0
        ? h('ul', { className: 'bt-ext-q-options' },
            options.map((opt, idx) => h('li', { key: `${key}:opt:${idx}` },
              h('span', { className: 'bt-ext-q-label' }, opt.label),
              opt.description ? h('span', { className: 'bt-set-hint' }, ` — ${opt.description}`) : null)))
        : null)
  }
  if (item.kind === 'user') {
    const imageNames = Array.isArray(item.imageRefs)
      ? item.imageRefs.map(f => f?.name).filter(Boolean)
      : []
    const fileNames = [
      ...imageNames,
      ...(Array.isArray(item.fileRefs) ? item.fileRefs.map(f => f?.name).filter(Boolean) : []),
    ]
    return h('div', { key, className: 'bt-ext-msg bt-ext-msg-user', 'data-ext-msg': 'user' },
      h('div', { className: 'bt-ext-msg-head' },
        h('span', { className: 'bt-ext-msg-role' }, item.answeredBy === 'desktop' ? t('You') : (caller || t('Caller'))),
        stamp ? h('span', { className: 'bt-ext-msg-time' }, stamp) : null),
      item.imageCount > 0
        ? h('div', { className: 'bt-set-hint' }, t('{count} images attached', { count: item.imageCount }))
        : null,
      fileNames.length > 0
        ? h('div', { className: 'bt-set-hint', 'data-ext-files': 'user' }, fileNames.join(' · '))
        : null,
      item.text ? h('div', { className: 'bt-ext-msg-text' }, item.text) : null)
  }
  const botFileNames = [
    ...(Array.isArray(item.presentedFiles) ? item.presentedFiles : []),
    ...(Array.isArray(item.fileRefs) ? item.fileRefs : []),
    ...(Array.isArray(item.imageRefs) ? item.imageRefs : []),
  ].map(f => f?.name || (f?.mime?.startsWith?.('image/') ? 'image' : '')).filter(Boolean)
  return h('div', { key, className: 'bt-ext-msg bt-ext-msg-bot', 'data-ext-msg': 'bot' },
    h('div', { className: 'bt-ext-msg-head' },
      h('span', { className: 'bt-ext-msg-role' }, botName),
      stamp ? h('span', { className: 'bt-ext-msg-time' }, stamp) : null),
    item.text
      ? h('div', { className: 'bt-ext-msg-md' },
          h(MarkdownText, { text: item.text || '', labels: mdLabels(), variant: 'compact' }))
      : null,
    botFileNames.length > 0
      ? h('div', { className: 'bt-set-hint', 'data-ext-files': 'bot' }, botFileNames.join(' · '))
      : null)
}

function itemKey(item) {
  if (item?.id !== undefined && item?.id !== null && String(item.id) !== '') return String(item.id)
  return `${item?.sessionId ?? ''}:${item?.kind ?? ''}:${item?.seq ?? ''}:${item?.text ?? ''}`
}

function mergeItems(prev, next, prepend = false) {
  const a = Array.isArray(prev) ? prev : []
  const b = Array.isArray(next) ? next : []
  if (b.length === 0) return a
  if (prepend) {
    const seen = new Set()
    const out = []
    for (const item of [...b, ...a]) {
      if (!item) continue
      const key = itemKey(item)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(item)
    }
    return out
  }
  const updates = new Map()
  for (const item of b) {
    if (!item) continue
    updates.set(itemKey(item), item)
  }
  const out = []
  const placed = new Set()
  for (const item of a) {
    if (!item) continue
    const key = itemKey(item)
    if (placed.has(key)) continue
    placed.add(key)
    out.push(updates.has(key) ? updates.get(key) : item)
  }
  for (const item of b) {
    if (!item) continue
    const key = itemKey(item)
    if (placed.has(key)) continue
    placed.add(key)
    out.push(item)
  }
  return out
}

function formatTimestamp(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  try {
    return new Intl.DateTimeFormat(dateLocale(), {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ms))
  } catch {
    return ''
  }
}

export function ExternalThreadDialog({ thread, botName, actions, onClose }) {
  const threadId = thread?.threadId ?? thread?.thread_id ?? ''
  const botId = thread?.botId ?? thread?.bot_id ?? ''
  const threadKey = thread?.threadKey ?? thread?.thread_key ?? ''
  const callerId = thread?.callerId ?? thread?.userId ?? thread?.user_id ?? ''
  const userName = thread?.userName ?? thread?.user_name ?? callerId
  const initialStatus = String(thread?.activeRun?.status ?? '').trim()

  const [items, setItems] = useState([])
  const [cursor, setCursor] = useState(null)
  const [olderCursor, setOlderCursor] = useState(null)
  const [hasOlder, setHasOlder] = useState(false)
  const [running, setRunning] = useState(ACTIVE_STATUS_SET.has(initialStatus))
  const [resolvedBotName, setResolvedBotName] = useState(botName || thread?.botName || botId)
  const [archivedAt, setArchivedAt] = useState(thread?.archivedAt ?? null)
  const [loading, setLoading] = useState(true)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')

  const reqSeq = useRef(0)
  const cursorRef = useRef(null)
  cursorRef.current = cursor

  const applyInitial = useCallback((res) => {
    const nextItems = Array.isArray(res?.items) ? res.items : []
    setItems(nextItems)
    const nextCursor = res?.cursor ?? null
    cursorRef.current = nextCursor
    setCursor(nextCursor)
    setOlderCursor(res?.olderCursor ?? null)
    setHasOlder(Boolean(res?.hasOlder))
    setRunning(Boolean(res?.running))
    if (res?.thread?.botName) setResolvedBotName(res.thread.botName)
    if (res?.thread?.archivedAt != null) setArchivedAt(res.thread.archivedAt)
  }, [])

  useEffect(() => {
    if (!threadId || typeof actions?.readExternalThreadMessages !== 'function') {
      setItems([])
      setCursor(null)
      setOlderCursor(null)
      setHasOlder(false)
      setLoading(false)
      return undefined
    }
    const seq = ++reqSeq.current
    setItems([])
    setCursor(null)
    cursorRef.current = null
    setOlderCursor(null)
    setHasOlder(false)
    setResolvedBotName(botName || thread?.botName || botId)
    setArchivedAt(thread?.archivedAt ?? null)
    setRunning(ACTIVE_STATUS_SET.has(initialStatus))
    setLoading(true)
    setError('')
    let alive = true
    void Promise.resolve(actions.readExternalThreadMessages({
      ...(botId ? { botId } : {}),
      threadId,
      limit: PAGE_LIMIT,
    }))
      .then((res) => {
        if (!alive || reqSeq.current !== seq) return
        applyInitial(res)
      })
      .catch((failure) => {
        if (!alive || reqSeq.current !== seq) return
        setError(accessErrorText(failure))
      })
      .finally(() => {
        if (!alive || reqSeq.current !== seq) return
        setLoading(false)
      })
    return () => { alive = false }
  }, [threadId, botId, botName, thread?.botName, thread?.archivedAt, initialStatus, actions, applyInitial])

  const refresh = useCallback(async () => {
    if (!threadId || typeof actions?.readExternalThreadMessages !== 'function') return
    const seq = ++reqSeq.current
    const activeCursor = cursorRef.current
    setRefreshing(true)
    setError('')
    try {
      const res = await actions.readExternalThreadMessages({
        ...(botId ? { botId } : {}),
        threadId,
        ...(activeCursor ? { cursor: activeCursor } : {}),
        limit: PAGE_LIMIT,
      })
      if (reqSeq.current !== seq) return
      if (activeCursor) {
        const nextItems = Array.isArray(res?.items) ? res.items : []
        if (nextItems.length > 0) setItems(prev => mergeItems(prev, nextItems, false))
        const nextCursor = res?.cursor ?? activeCursor
        cursorRef.current = nextCursor
        setCursor(nextCursor)
        setRunning(Boolean(res?.running))
        if (res?.thread?.botName) setResolvedBotName(res.thread.botName)
        if (res?.thread?.archivedAt != null) setArchivedAt(res.thread.archivedAt)
      } else {
        applyInitial(res)
      }
    } catch (failure) {
      if (reqSeq.current !== seq) return
      setError(accessErrorText(failure))
    } finally {
      if (reqSeq.current === seq) setRefreshing(false)
    }
  }, [threadId, botId, actions, applyInitial])

  const loadOlder = useCallback(async () => {
    if (!threadId || !olderCursor || loadingOlder || typeof actions?.readExternalThreadMessages !== 'function') return
    const seq = ++reqSeq.current
    setLoadingOlder(true)
    setError('')
    try {
      const res = await actions.readExternalThreadMessages({
        ...(botId ? { botId } : {}),
        threadId,
        before: olderCursor,
        limit: PAGE_LIMIT,
      })
      if (reqSeq.current !== seq) return
      const nextItems = Array.isArray(res?.items) ? res.items : []
      setItems(prev => mergeItems(prev, nextItems, true))
      setOlderCursor(res?.olderCursor ?? null)
      setHasOlder(Boolean(res?.hasOlder))
      setRunning(Boolean(res?.running))
    } catch (failure) {
      if (reqSeq.current !== seq) return
      setError(accessErrorText(failure))
    } finally {
      if (reqSeq.current === seq) setLoadingOlder(false)
    }
  }, [threadId, botId, olderCursor, loadingOlder, actions])

  useEffect(() => {
    if (!threadId || !running || typeof actions?.readExternalThreadMessages !== 'function') return undefined
    const timer = setInterval(() => {
      void refresh()
    }, POLL_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [threadId, running, actions, refresh])

  if (!threadId) return null

  const statusKey = running ? (ACTIVE_STATUS_SET.has(initialStatus) ? initialStatus : 'running') : initialStatus
  const titleLabel = [resolvedBotName, threadKey || threadId].filter(Boolean).join(' · ')
  const displayCaller = userName || callerId

  return h(Dialog, {
    variant: 'modal',
    portalTarget: 'body',
    ariaModal: true,
    label: t('External conversation'),
    className: 'bt-ext-dialog',
    onClose,
  },
  h('div', { className: 'bt-ext-dialog-inner', 'data-ext-thread-dialog': threadId },
    h('div', { className: 'bt-ext-dialog-head' },
      h('div', { className: 'bt-ext-dialog-titles' },
        h('h3', { className: 'bt-ext-dialog-title' }, titleLabel),
        h('div', { className: 'bt-ext-dialog-meta' },
          displayCaller ? h('span', { className: 'bt-set-hint' }, displayCaller) : null,
          h('span', { className: 'bt-tag' }, t('Read-only')),
          statusKey
            ? h('span', {
                className: 'bt-tag',
                'data-tone': WARN_STATUS_SET.has(statusKey) ? 'warn' : undefined,
              }, t(EXTERNAL_THREAD_STATUS_LABELS[statusKey] ?? statusKey))
            : null,
          archivedAt != null ? h('span', { className: 'bt-tag' }, t('Archived')) : null)),
      h('div', { className: 'bt-ext-dialog-actions' },
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          disabled: loading || refreshing,
          onClick: () => void refresh(),
        }, h(RefreshIcon), refreshing ? t('Loading…') : t('Refresh')),
        h('button', {
          type: 'button',
          className: 'bt-icon-btn',
          'aria-label': t('Close'),
          onClick: onClose,
        }, h(CloseIcon)))),

    h('div', { className: 'bt-ext-dialog-body', 'data-ext-thread-messages': '' },
      h(StatusAlert, { error }),
      hasOlder
        ? h('div', { className: 'bt-ext-load-more' },
            h('button', {
              type: 'button',
              className: 'bt-soft bt-soft-sm',
              'data-ext-load-earlier': '',
              disabled: loadingOlder,
              onClick: () => void loadOlder(),
            }, loadingOlder ? t('Loading…') : t('Load earlier')))
        : null,
      loading && items.length === 0
        ? h('div', { className: 'bt-ext-loading', role: 'status' }, t('Loading…'))
        : items.length === 0
          ? h(EmptyState, null, t('No messages in this external conversation yet.'))
          : items.map((item) => {
              const key = itemKey(item)
              const stamp = formatTimestamp(item.time)
              return renderExternalMessageItem(item, { key, caller: displayCaller, botName: resolvedBotName, stamp })
            })),

    h('div', { className: 'bt-ext-dialog-foot' },
      h('span', { className: 'bt-set-hint' },
        t('Read-only view of an isolated external session. External replies go directly to the caller.')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onClose }, t('Close')))))
}

export function BotExternalThreadsSection({ bot, actions, isMainBot }) {
  const [threads, setThreads] = useState([])
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [viewing, setViewing] = useState(null)
  const reqSeq = useRef(0)

  const canList = !isMainBot && Boolean(bot?.id) && typeof actions?.listExternalThreads === 'function'

  const loadThreads = useCallback(async () => {
    if (!canList) {
      setThreads([])
      setLoading(false)
      setError('')
      return
    }
    const seq = ++reqSeq.current
    setLoading(true)
    setError('')
    try {
      const res = await actions.listExternalThreads({ botId: bot.id })
      if (reqSeq.current !== seq) return
      const next = Array.isArray(res) ? res : (Array.isArray(res?.threads) ? res.threads : [])
      setThreads(next)
    } catch (failure) {
      if (reqSeq.current !== seq) return
      setError(accessErrorText(failure))
    } finally {
      if (reqSeq.current === seq) setLoading(false)
    }
  }, [canList, bot?.id, actions])

  useEffect(() => {
    setViewing(null)
    setQuery('')
    void loadThreads()
  }, [bot?.id, bot?.externalAccess, loadThreads])

  if (!canList) return null
  if (!bot.externalAccess && threads.length === 0 && !loading && !error) return null

  const terms = queryTermsOf(query)
  const shownThreads = terms.length === 0
    ? threads
    : threads.filter((entry) => {
        const tid = entry.threadId ?? entry.thread_id ?? ''
        const statusKey = String(entry?.activeRun?.status ?? '').trim()
        const statusLabel = statusKey ? t(EXTERNAL_THREAD_STATUS_LABELS[statusKey] ?? statusKey) : ''
        const hay = [
          entry.userName,
          entry.callerId,
          entry.threadKey,
          tid,
          statusLabel,
          statusKey,
          entry.preview,
        ].join(' ').toLowerCase()
        return terms.every(term => hay.includes(term))
      })

  return h('section', { className: 'bt-ext-section', 'data-ext-threads-section': '' },
    h('div', { className: 'bt-ext-section-head' },
      h('div', { className: 'bt-section-title' },
        threads.length > 0
          ? `${t('External conversations')} · ${threads.length}`
          : t('External conversations')),
      h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm',
        disabled: loading,
        onClick: () => void loadThreads(),
      }, h(RefreshIcon), t('Refresh'))),
    error ? h(StatusAlert, { error }) : null,
    threads.length > 4
      ? h(SearchInput, {
          value: query,
          onChange: setQuery,
          placeholder: t('Search caller, key, status, or preview…'),
          label: t('External conversations'),
        })
      : null,
    loading && threads.length === 0
      ? h('div', { className: 'bt-set-hint' }, t('Loading…'))
      : threads.length === 0
        ? h('div', { className: 'bt-set-hint' }, t('No external conversations yet.'))
        : shownThreads.length === 0
          ? h('div', { className: 'bt-set-hint' }, t('No matching external conversations.'))
          : h('div', { className: 'bt-ext-list' },
              shownThreads.map((entry) => {
                const tid = entry.threadId ?? entry.thread_id ?? ''
                const statusKey = String(entry?.activeRun?.status ?? '').trim()
                const caller = entry.userName ?? entry.callerId ?? ''
                const key = entry.threadKey || tid
                const preview = normalizePreview(entry.preview)
                const updated = formatTimestamp(entry.updatedAt)
                return h('button', {
                  key: tid,
                  type: 'button',
                  className: 'bt-ext-row',
                  'data-ext-thread-row': tid,
                  onClick: () => {
                    if (typeof actions?.openExternalThread === 'function') actions.openExternalThread(bot.id, tid)
                    else setViewing(entry)
                  },
                },
                h('span', { className: 'bt-ext-row-copy' },
                  h('span', { className: 'bt-ext-row-title' },
                    caller ? h('span', { className: 'bt-ext-row-caller' }, caller) : null,
                    caller && key ? h('span', { className: 'bt-ext-item-sep', 'aria-hidden': true }, '·') : null,
                    key ? h(MiddleEllipsis, { text: key, kind: 'id', title: key }) : null),
                  preview ? h('span', { className: 'bt-ext-row-preview' }, preview) : null,
                  updated ? h('span', { className: 'bt-set-hint' }, updated) : null),
                h('span', { className: 'bt-ext-row-side' },
                  statusKey
                    ? h('span', {
                        className: 'bt-tag',
                        'data-tone': WARN_STATUS_SET.has(statusKey) ? 'warn' : undefined,
                      }, t(EXTERNAL_THREAD_STATUS_LABELS[statusKey] ?? statusKey))
                    : null,
                  h('span', { className: 'bt-ext-row-go' }, t('View chat'), h(ChevronRightIcon))))
              })),
    viewing
      ? h(ExternalThreadDialog, {
          thread: viewing,
          botName: bot.name,
          actions,
          onClose: () => setViewing(null),
        })
      : null)
}

export const EXTERNAL_THREADS_CSS = `
.bt-ext-dialog{width:min(760px,100%);height:min(720px,calc(100% - 32px));max-height:calc(100% - 32px)}
.bt-ext-dialog-inner{display:flex;flex-direction:column;height:100%;min-height:0}
.bt-ext-dialog-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:16px 18px 12px;border-bottom:.5px solid var(--bt-line);flex:none}
.bt-ext-dialog-titles{display:flex;flex-direction:column;gap:6px;min-width:0}
.bt-ext-dialog-title{margin:0;font-size:15px;line-height:20px;font-weight:600;color:var(--bt-ink);overflow-wrap:anywhere}
.bt-ext-dialog-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.bt-ext-dialog-actions{display:flex;align-items:center;gap:6px;flex:none}
.bt-ext-dialog-body{display:flex;flex-direction:column;gap:10px;padding:14px 18px;overflow-y:auto;flex:1 1 auto;min-height:0}
.bt-ext-load-more{display:flex;justify-content:center}
.bt-ext-loading{font-size:12.5px;line-height:18px;color:var(--bt-ink-3);text-align:center;padding:18px 0}
.bt-ext-divider{display:flex;align-items:center;gap:10px;font-size:11.5px;line-height:16px;color:var(--bt-ink-3);margin:4px 0}
.bt-ext-divider::before,.bt-ext-divider::after{content:"";flex:1 1 auto;height:1px;background:var(--bt-line)}
.bt-ext-msg{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:12px;border:.5px solid var(--bt-line);background:var(--bt-hover)}
.bt-ext-msg-user{align-self:flex-end;max-width:85%;background:color-mix(in srgb,var(--bt-accent) 10%,var(--bt-main));border-color:color-mix(in srgb,var(--bt-accent) 26%,var(--bt-line))}
.bt-ext-msg-bot{align-self:flex-start;max-width:92%;background:var(--bt-main)}
.bt-ext-msg-question{align-self:flex-start;max-width:92%;background:color-mix(in srgb,var(--bt-star) 10%,var(--bt-main));border-color:color-mix(in srgb,var(--bt-star) 34%,var(--bt-line))}
.bt-ext-msg-head{display:flex;align-items:center;justify-content:space-between;gap:10px}
.bt-ext-msg-role{font-size:11.5px;line-height:16px;font-weight:600;color:var(--bt-ink-2)}
.bt-ext-msg-time{font-size:11px;line-height:16px;color:var(--bt-ink-3);white-space:nowrap}
.bt-ext-msg-text{font-size:13px;line-height:19px;color:var(--bt-ink);white-space:pre-wrap;overflow-wrap:anywhere}
.bt-ext-msg-md{font-size:13px;line-height:19px;color:var(--bt-ink);overflow-wrap:anywhere}
.bt-ext-q-options{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px;font-size:12.5px;line-height:18px;color:var(--bt-ink)}
.bt-ext-q-label{font-weight:500}
.bt-ext-dialog-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 18px 14px;border-top:.5px solid var(--bt-line);flex:none}
.bt-ext-section{display:flex;flex-direction:column;gap:8px}
.bt-ext-section-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.bt-ext-section-head .bt-section-title{margin:0}
.bt-ext-list{display:flex;flex-direction:column;gap:6px}
.bt-ext-row{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:8px 10px;border-radius:10px;border:.5px solid var(--bt-line);background:var(--bt-hover);color:inherit;text-align:left;font:inherit;cursor:pointer}
.bt-ext-row:hover{border-color:var(--bt-line-2)}
.bt-ext-row-copy{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 auto}
.bt-ext-row-title{display:flex;align-items:baseline;gap:5px;min-width:0;font-size:12.5px;line-height:18px;font-weight:500;color:var(--bt-ink);overflow:hidden;white-space:nowrap}
.bt-ext-row-caller{flex:none;font-weight:600}
.bt-ext-row-preview{font-size:12px;line-height:17px;color:var(--bt-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-ext-row-side{display:inline-flex;align-items:center;gap:6px;flex:none}
.bt-ext-row-go{display:inline-flex;align-items:center;gap:2px;font-size:12px;line-height:16px;color:var(--bt-ink-3);white-space:nowrap}
.bt-ext-chip-sep{flex:none;width:1px;height:16px;background:var(--bt-line);margin:0 4px 0 2px}
.bt-ext-island-chip{height:26px;margin-right:7px;padding:0 9px;gap:5px;border:0;border-radius:999px;white-space:nowrap;font-variant-numeric:tabular-nums}
.bt-ext-island-chip[data-tone="warn"]{background:color-mix(in srgb,var(--bt-star) 16%,transparent);color:var(--bt-warn)}
.bt-ext-island-chip[data-tone="warn"]:hover{background:color-mix(in srgb,var(--bt-star) 24%,transparent)}
.bt-ext-island-chip[data-tone="run"]{background:color-mix(in srgb,var(--bt-green) 14%,transparent);color:color-mix(in srgb,var(--bt-green) 80%,var(--bt-ink))}
.bt-ext-island-chip[data-tone="run"]:hover{background:color-mix(in srgb,var(--bt-green) 22%,transparent)}
.bt-ext-island-chip[data-tone="idle"]{background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-ext-island-chip[data-tone="idle"]:hover{background:color-mix(in srgb,var(--bt-ink) 9%,transparent);color:var(--bt-ink)}
.bt-ext-island-chip[aria-expanded="true"]{box-shadow:0 0 0 2px color-mix(in srgb,var(--bt-accent) 36%,transparent)}
.bt-ext-island-chip-lbl{line-height:18px}
.bt-ext-chev{display:inline-flex;align-items:center;justify-content:center;width:13px;height:13px;flex:none;transition:transform .14s ease}
.bt-ext-chev svg{width:13px;height:13px}
.bt-ext-island-chip[aria-expanded="true"] .bt-ext-chev,.bt-ext-switcher[aria-expanded="true"] .bt-ext-chev{transform:rotate(180deg)}
.bt-ext-island-panel .bt-island-panel-body{padding:0;gap:0;max-height:none;overflow:visible}
.bt-ext-picker{display:flex;flex-direction:column;min-height:0;width:100%}
.bt-ext-picker-head{display:flex;flex-direction:column;gap:8px;padding:12px 12px 8px;flex:none}
.bt-ext-picker-search{height:34px;border-radius:9px;background:var(--bt-main)}
.bt-ext-filters,.bt-ext-callers{display:flex;flex-wrap:wrap;align-items:center;gap:4px}
.bt-ext-filter,.bt-ext-caller-pill{appearance:none;width:auto;min-height:0;border:0;border-radius:999px;padding:3px 9px;background:var(--bt-hover);color:var(--bt-ink-2);font:inherit;font-size:12px;line-height:18px;font-weight:500;cursor:pointer;white-space:nowrap;font-variant-numeric:tabular-nums;transition:background-color .12s ease,color .12s ease}
.bt-ext-filter:hover,.bt-ext-caller-pill:hover{color:var(--bt-ink);background:color-mix(in srgb,var(--bt-ink) 9%,transparent)}
.bt-ext-filter[aria-pressed="true"]{background:var(--bt-ink);color:var(--bt-main)}
.bt-ext-caller-pill{background:transparent;padding:2px 8px}
.bt-ext-caller-pill[aria-pressed="true"]{background:color-mix(in srgb,var(--bt-accent) 13%,transparent);color:var(--bt-accent)}
.bt-ext-picker-list{flex:1 1 auto;min-height:0;max-height:min(360px,52vh);overflow-y:auto;overscroll-behavior:contain;padding:4px 8px 10px;display:flex;flex-direction:column;gap:12px}
.bt-ext-picker-empty{padding:24px 12px;font-size:13px;line-height:20px}
.bt-ext-group{display:flex;flex-direction:column;gap:2px}
.bt-ext-group-label{padding:4px 10px 2px;font-size:12px;line-height:16px;font-weight:600;color:var(--bt-ink-3);font-variant-numeric:tabular-nums}
.bt-ext-item{appearance:none;border:0;background:transparent;color:inherit;font:inherit;text-align:left;width:100%;padding:8px 10px;border-radius:10px;cursor:pointer;display:flex;flex-direction:column;align-items:stretch;gap:3px;box-sizing:border-box;transition:background-color .1s ease}
.bt-ext-item:hover,.bt-ext-item[data-cursor]{background:var(--bt-hover)}
.bt-ext-item[aria-pressed="true"]{background:color-mix(in srgb,var(--bt-accent) 11%,transparent)}
.bt-ext-item[data-archived]{opacity:.82}
.bt-ext-item-main{padding:7px 10px}
.bt-ext-item-main-label{font-size:13px;line-height:20px;font-weight:600;color:var(--bt-ink)}
.bt-ext-item-top{display:flex;align-items:center;gap:6px;min-width:0;width:100%}
.bt-ext-item-caller{flex:none;font-size:13px;line-height:20px;font-weight:600;color:var(--bt-ink)}
.bt-ext-item-sep{flex:none;color:var(--bt-ink-3)}
.bt-ext-item-key{flex:1 1 auto;min-width:0;overflow:hidden;font-family:var(--bt-mono);font-size:12px;line-height:20px;color:var(--bt-ink-2)}
.bt-ext-item-time{flex:none;font-size:12px;line-height:18px;color:var(--bt-ink-3);white-space:nowrap;font-variant-numeric:tabular-nums}
.bt-ext-item-preview{padding-left:13px;font-size:12px;line-height:18px;color:var(--bt-ink-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-ext-item-meta{padding-left:13px;display:flex;align-items:center;gap:6px}
.bt-ext-item-status{font-size:12px;line-height:17px;color:var(--bt-ink-3)}
.bt-ext-item-status[data-tone="warn"]{color:var(--bt-warn);font-weight:500}
.bt-ext-item-status[data-tone="run"]{color:color-mix(in srgb,var(--bt-green) 80%,var(--bt-ink));font-weight:500}
.bt-ext-item-status[data-tone="fail"]{color:var(--bt-danger);font-weight:500}
.bt-ext-picker mark{background:color-mix(in srgb,var(--bt-star) 32%,transparent);color:inherit;border-radius:3px;padding:0 1px}
.bt-ext-picker-foot{flex:none;display:flex;align-items:center;justify-content:space-between;padding:8px 12px;border-top:.5px solid var(--bt-line);font-size:12px;line-height:18px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;background:color-mix(in srgb,var(--bt-hover) 55%,var(--bt-card))}
.bt-ext-topic-dot{width:7px;height:7px;border-radius:50%;flex:none}
.bt-ext-topic-dot-run{background:var(--bt-green)}
.bt-ext-topic-dot-warn{background:var(--bt-star)}
.bt-ext-topic-dot-fail{background:var(--bt-danger)}
.bt-ext-topic-dot-idle{background:var(--bt-ink-3);opacity:.45}
.bt-ext-back{appearance:none;border:0;background:transparent;color:var(--bt-ink-2);font:inherit;font-size:12.5px;line-height:18px;font-weight:500;padding:5px 8px;border-radius:8px;cursor:pointer;display:inline-flex;align-items:center;gap:3px;flex:none;white-space:nowrap;transition:background-color .12s ease,color .12s ease}
.bt-ext-back:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-ext-back svg{width:14px;height:14px}
.bt-ext-switcher{appearance:none;border:1px solid var(--bt-line);background:var(--bt-card);color:var(--bt-ink);font:inherit;font-size:13px;line-height:20px;font-weight:500;padding:4px 9px 4px 6px;border-radius:999px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:min(420px,52vw);box-sizing:border-box;transition:background-color .12s ease,border-color .12s ease}
.bt-ext-switcher:hover{background:var(--bt-hover);border-color:var(--bt-line-2)}
.bt-ext-switcher[aria-expanded="true"]{border-color:var(--bt-accent)}
.bt-ext-switcher-copy{display:inline-flex;align-items:center;gap:5px;min-width:0;overflow:hidden}
.bt-ext-switcher-caller{flex:none;font-size:13px;line-height:20px;font-weight:600;color:var(--bt-ink);white-space:nowrap}
.bt-ext-switcher-key{flex:0 1 auto;min-width:0;overflow:hidden;font-family:var(--bt-mono);font-size:12px;line-height:20px;color:var(--bt-ink-2)}
.bt-ext-switcher-count{flex:none;display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:var(--bt-hover);color:var(--bt-ink-2);font-size:11.5px;line-height:16px;font-weight:600;font-variant-numeric:tabular-nums}
.bt-menu.bt-ext-popover{width:min(440px,calc(100vw - 16px));padding:0;overflow:hidden;border-radius:14px}
.bt-menu.bt-ext-popover .bt-menu-scroll{padding:0;gap:0;overflow:hidden;display:flex;flex-direction:column}
.bt-menu.bt-ext-popover .bt-ext-filter,.bt-menu.bt-ext-popover .bt-ext-caller-pill,.bt-menu.bt-ext-popover .bt-ui-search-clear{width:auto;min-height:0}
.bt-menu.bt-ext-popover .bt-ext-filter{padding:3px 9px;border-radius:999px;background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-menu.bt-ext-popover .bt-ext-filter[aria-pressed="true"]{background:var(--bt-ink);color:var(--bt-main)}
.bt-menu.bt-ext-popover .bt-ext-caller-pill{padding:2px 8px;border-radius:999px;background:transparent;color:var(--bt-ink-2)}
.bt-menu.bt-ext-popover .bt-ext-caller-pill[aria-pressed="true"]{background:color-mix(in srgb,var(--bt-accent) 13%,transparent);color:var(--bt-accent)}
.bt-menu.bt-ext-popover .bt-ext-item{width:100%;flex-direction:column;align-items:stretch;gap:3px;padding:8px 10px;border-radius:10px}
.bt-menu.bt-ext-popover .bt-ext-item[aria-pressed="true"]{background:color-mix(in srgb,var(--bt-accent) 11%,transparent)}
.bt-menu.bt-ext-popover .bt-ext-item:hover,.bt-menu.bt-ext-popover .bt-ext-item[data-cursor]{background:var(--bt-hover)}
.bt-menu.bt-ext-popover .bt-ui-search-clear svg{width:12px;height:12px;margin:0}
.bt-ext-pane-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 16px;border-bottom:.5px solid var(--bt-line);background:var(--bt-main);flex:none;min-height:54px;box-sizing:border-box}
.bt-ext-pane-title-wrap{display:flex;align-items:center;gap:8px;min-width:0;flex:1 1 auto;flex-wrap:wrap}
.bt-ext-pane-tags{display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap}
.bt-ext-pane-log{display:flex;flex-direction:column;gap:10px;padding-top:16px}
.bt-ext-tool{display:flex;align-items:center;gap:8px;padding:6px 10px;align-self:flex-start}
.bt-ext-tool .dsb-tool-name{font-weight:600;font-family:var(--bt-mono);font-size:11.5px;color:var(--bt-ink)}
.bt-ext-tool .dsb-tool-sum{color:var(--bt-ink-2);font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1 1 auto;min-width:0}
.bt-ext-tool .dsb-tool-meta{color:var(--bt-ink-3);font-size:11px;flex:none}
.bt-ext-pane-foot{display:flex;justify-content:center;padding:10px 18px 16px;flex:none;background:var(--bt-main)}
.bt-ext-ro-bar{width:100%;max-width:var(--bt-chat-w,748px);padding:9px 14px;border-radius:12px;background:var(--bt-hover);border:.5px solid var(--bt-line);color:var(--bt-ink-2);font-size:12px;line-height:18px;box-sizing:border-box}
.bt-ext-composer{width:100%;max-width:var(--bt-chat-w,748px);display:flex;flex-direction:column;gap:8px;padding:10px 10px 10px 12px;border-radius:16px;background:var(--bt-card);border:1px solid var(--bt-line);box-sizing:border-box;transition:border-color .14s ease,box-shadow .14s ease}
.bt-ext-composer:focus-within{border-color:var(--bt-line-2);box-shadow:0 2px 10px rgba(0,0,0,.04)}
.bt-ext-composer[data-drag-over]{border-color:var(--bt-accent);background:color-mix(in srgb,var(--bt-accent) 4%,var(--bt-card))}
.bt-ext-attach-list{display:flex;flex-wrap:wrap;gap:6px}
.bt-ext-attach-chip{display:inline-flex;align-items:center;gap:8px;max-width:240px;padding:5px 6px 5px 5px;border-radius:10px;background:var(--bt-hover);box-sizing:border-box}
.bt-ext-attach-chip[data-status="error"]{background:color-mix(in srgb,var(--bt-danger) 10%,var(--bt-hover))}
.bt-ext-attach-thumb{width:32px;height:32px;border-radius:6px;object-fit:cover;flex:none}
.bt-ext-attach-icon{width:28px;height:28px;border-radius:6px;background:var(--bt-main);color:var(--bt-ink-2);display:inline-flex;align-items:center;justify-content:center;flex:none}
.bt-ext-attach-icon svg{width:14px;height:14px}
.bt-ext-attach-meta{display:flex;flex-direction:column;min-width:0;gap:1px}
.bt-ext-attach-name{font-size:12px;line-height:17px;font-weight:500;color:var(--bt-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-ext-attach-sub{font-size:12px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-ext-attach-chip[data-status="error"] .bt-ext-attach-sub{color:var(--bt-danger)}
.bt-ext-attach-rm{appearance:none;border:0;background:transparent;color:var(--bt-ink-3);width:22px;height:22px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex:none;padding:0}
.bt-ext-attach-rm:hover{background:color-mix(in srgb,var(--bt-ink) 8%,transparent);color:var(--bt-ink)}
.bt-ext-attach-rm svg{width:12px;height:12px}
.bt-ext-composer-row{display:flex;align-items:flex-end;gap:8px;min-width:0}
.bt-ext-composer-btn{appearance:none;border:0;background:transparent;color:var(--bt-ink-2);width:32px;height:32px;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex:none;padding:0;transition:background-color .12s ease,color .12s ease}
.bt-ext-composer-btn:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-ext-composer-btn:disabled{opacity:.4;cursor:default}
.bt-ext-composer-input{flex:1 1 auto;min-width:0;min-height:24px;max-height:160px;padding:5px 2px;margin:0;border:0;outline:0;resize:none;background:transparent;color:var(--bt-ink);font:inherit;font-size:13px;line-height:1.6;box-sizing:border-box;overflow-y:auto}
.bt-ext-composer-input::placeholder{color:var(--bt-ink-3)}
.bt-ext-send-btn{appearance:none;border:0;background:var(--bt-ink);color:var(--bt-main);width:32px;height:32px;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex:none;padding:0;transition:opacity .12s ease,transform .12s ease}
.bt-ext-send-btn:disabled{opacity:.3;cursor:default}
.bt-ext-send-btn:hover:not(:disabled){opacity:.88}
`
