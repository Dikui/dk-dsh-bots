import { accessErrorText } from './gateway-feedback.js'
// Read-only viewer and main-column pane for isolated external Bot conversations,
// shared between Settings -> External Access, each external Bot's Details drawer,
// the top topic capsule bar, and the main conversation area.
import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useOptionKeys as useBlueprintOptionKeys } from '../deep-view/option-keys.js'
import { Dialog } from './ui/dialog.js'
import { useOptionKeys } from './ui/deep-view-blocks.js'
import { EmptyState, StatusAlert } from './ui/controls.js'
import { MarkdownText } from './dsh-primitives.js'
import { ChevronRightIcon, CloseIcon, RefreshIcon } from './icons.js'
import { BotAvatar } from './mark.js'
import { ToolApprovalCard } from './approval-card.js'
import { externalThreadApprovalsOf } from './approval-match.js'
import { ConfigProposalCard, externalThreadConfigProposalsOf } from './config-proposal-card.js'
import { ExternalThreadExtensionRequests, useExtensionRequestIndex } from './extension-requests.js'
import { externalThreadWaitsOf } from './inbox-summary.js'
import { ExternalQuestionCard } from './questions.js'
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

const useEmptyWork = selector => selector({ approvals: [] })

export function ExternalTopicBar({ bot, roster, activeThreadId = null, showArchived = false, onToggleArchived, actions, useWork, compact = false }) {
  const [localShowArchived, setLocalShowArchived] = useState(false)
  const archOpen = typeof onToggleArchived === 'function' ? showArchived : localShowArchived
  const toggleArch = () => {
    if (typeof onToggleArchived === 'function') onToggleArchived()
    else setLocalShowArchived(v => !v)
  }
  const useReadWork = useWork ?? useEmptyWork
  const approvals = useReadWork(w => w?.approvals)
  const extIndex = useExtensionRequestIndex(roster)
  const botThreads = useMemo(() => {
    const list = Array.isArray(roster?.externalThreads) ? roster.externalThreads : []
    return list.filter(tr => tr && tr.botId === bot?.id)
  }, [roster?.externalThreads, bot?.id])
  if (!bot || botThreads.length === 0) return null

  const activeThreads = []
  const archivedThreads = []
  for (const tr of botThreads) {
    if (tr.archivedAt != null) archivedThreads.push(tr)
    else activeThreads.push(tr)
  }
  const isWaiting = tr => isExternalThreadWaiting(tr, { roster, botId: bot.id, approvals, extIndex })
  activeThreads.sort((a, b) => {
    const aw = isWaiting(a) ? 0 : (isActiveExternalStatus(a.status) ? 1 : 2)
    const bw = isWaiting(b) ? 0 : (isActiveExternalStatus(b.status) ? 1 : 2)
    if (aw !== bw) return aw - bw
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
  })
  const renderChip = (tr, archived = false) => {
    const waiting = !archived && isWaiting(tr)
    const running = !archived && !waiting && isActiveExternalStatus(tr.status)
    const label = [tr.callerName || tr.callerId, tr.threadKey || tr.threadId].filter(Boolean).join(' · ')
    return h('button', {
      key: tr.threadId,
      type: 'button',
      className: `bt-ext-topic${archived ? ' bt-ext-topic-archived' : ''}`,
      'data-ext-topic': tr.threadId,
      'aria-pressed': activeThreadId === tr.threadId,
      onClick: () => actions?.openExternalThread?.(bot.id, tr.threadId),
    },
    waiting ? h('span', { className: 'bt-ext-topic-dot bt-ext-topic-dot-warn', 'aria-hidden': true })
      : running ? h('span', { className: 'bt-ext-topic-dot bt-ext-topic-dot-run', 'aria-hidden': true })
        : null,
    h('span', { className: 'bt-ext-topic-label' }, label))
  }

  return h('div', {
    className: `bt-ext-topics${compact ? ' bt-ext-topics-float' : ''}`,
    role: 'navigation',
    'aria-label': t('External conversations'),
  },
  h('button', {
    type: 'button',
    className: 'bt-ext-topic',
    'data-ext-topic': 'main',
    'aria-pressed': activeThreadId === null,
    onClick: () => {
      actions?.closeExternalThread?.()
      actions?.openSession?.(bot.id)
    },
  }, t('Main chat')),
  activeThreads.map(tr => renderChip(tr, false)),
  archOpen ? archivedThreads.map(tr => renderChip(tr, true)) : null,
  archivedThreads.length > 0
    ? h('button', {
        type: 'button',
        className: 'bt-ext-topic bt-ext-topic-toggle',
        'aria-expanded': archOpen,
        onClick: toggleArch,
      }, `${t('Archived')} (${archivedThreads.length}) ${archOpen ? '▴' : '▾'}`)
    : null)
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
  const [showArchived, setShowArchived] = useState(() => threadMeta?.archivedAt != null)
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

  if (!bot || !threadId) return null

  const caller = threadMeta?.callerName || threadMeta?.callerId || ''
  const threadKey = threadMeta?.threadKey || threadId
  const statusKey = String(threadMeta?.status ?? (running ? 'running' : '')).trim()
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
        h(BotAvatar, { bot, size: 28, badge: false, live: false }),
        h('div', { className: 'bt-ext-pane-titles' },
          h('div', { className: 'bt-ext-pane-title-row' },
            h('span', { className: 'bt-ext-pane-title' }, titleLabel),
            h('span', { className: 'bt-tag bt-tag-external' }, t('External')),
            h('span', { className: 'bt-tag' }, t('Read-only')),
            statusKey ? h('span', {
              className: 'bt-tag',
              'data-tone': WARN_STATUS_SET.has(statusKey) ? 'warn' : undefined,
            }, t(EXTERNAL_THREAD_STATUS_LABELS[statusKey] ?? statusKey)) : null))),
      h('div', { className: 'bt-ext-dialog-actions' },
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
    h(ExternalTopicBar, {
      bot,
      roster,
      activeThreadId: threadId,
      showArchived,
      onToggleArchived: () => setShowArchived(v => !v),
      actions,
      useWork,
    }),
    h('div', { className: 'bt-dialog-log bt-ext-pane-log', 'data-ext-thread-messages': '' },
      h(StatusAlert, { error }),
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
        : items.length === 0 && threadApprovals.length === 0 && threadConfigs.length === 0 && !threadQuestion && !hasThreadExtReqs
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
        threadConfigs.map(proposal => h('div', { key: `cfg:${proposal.id}:${proposal.version}`, className: 'bt-q-inline' },
          h(ConfigProposalCard, { sessionId: proposal.sessionId ?? bot.sessionId ?? bot.id, bot, proposal, roster, actions, readOnly }))),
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
      h('div', { className: 'bt-ext-ro-bar' },
        t('Read-only external session · Replies go directly to the caller.')))))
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
    const fileNames = Array.isArray(item.fileRefs)
      ? item.fileRefs.map(f => f?.name).filter(Boolean)
      : []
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
    void loadThreads()
  }, [bot?.id, bot?.externalAccess, loadThreads])

  if (!canList) return null
  if (!bot.externalAccess && threads.length === 0 && !loading && !error) return null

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
    loading && threads.length === 0
      ? h('div', { className: 'bt-set-hint' }, t('Loading…'))
      : threads.length === 0
        ? h('div', { className: 'bt-set-hint' }, t('No external conversations yet.'))
        : h('div', { className: 'bt-ext-list' },
            threads.map((entry) => {
              const tid = entry.threadId ?? entry.thread_id ?? ''
              const statusKey = String(entry?.activeRun?.status ?? '').trim()
              const caller = entry.userName ?? entry.callerId ?? ''
              const label = [caller, entry.threadKey || tid].filter(Boolean).join(' · ')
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
                h('span', { className: 'bt-ext-row-title' }, label),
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
.bt-ext-row-title{font-size:12.5px;line-height:17px;font-weight:500;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-ext-row-side{display:inline-flex;align-items:center;gap:6px;flex:none}
.bt-ext-row-go{display:inline-flex;align-items:center;gap:2px;font-size:12px;line-height:16px;color:var(--bt-ink-3);white-space:nowrap}
.bt-head-stack{display:flex;flex-direction:column;align-items:center;gap:6px;align-self:flex-start;max-width:calc(100% - 96px);min-width:0;pointer-events:none;z-index:6}
.bt-ext-topics{display:flex;align-items:center;gap:6px;padding:8px 18px;border-bottom:.5px solid var(--bt-line);background:color-mix(in srgb,var(--bt-main) 92%,var(--bt-hover));overflow-x:auto;flex:none;pointer-events:auto}
.bt-ext-topics-float{position:relative;max-width:100%;padding:5px 10px;border:1px solid var(--bt-line);border-radius:999px;background:var(--bt-glass-bg,var(--bt-main));-webkit-backdrop-filter:blur(16px) saturate(180%);backdrop-filter:blur(16px) saturate(180%);box-shadow:var(--bt-glass-shadow,0 4px 14px rgba(0,0,0,.08));pointer-events:auto}
.bt-ext-topic{appearance:none;border:1px solid var(--bt-line);background:var(--bt-card);color:var(--bt-ink-2);border-radius:999px;padding:4px 10px;font:inherit;font-size:11.5px;line-height:16px;font-weight:500;cursor:pointer;display:inline-flex;align-items:center;gap:5px;white-space:nowrap;flex:none;transition:background-color .12s ease,color .12s ease,border-color .12s ease}
.bt-ext-topic:hover{border-color:var(--bt-line-2);color:var(--bt-ink)}
.bt-ext-topic[aria-pressed="true"]{background:var(--bt-ink);color:var(--bt-main);border-color:var(--bt-ink);font-weight:600}
.bt-ext-topic-archived{opacity:.78}
.bt-ext-topic-toggle{background:transparent;border-style:dashed;color:var(--bt-ink-3)}
.bt-ext-topic-dot{width:6px;height:6px;border-radius:50%;flex:none}
.bt-ext-topic-dot-run{background:var(--bt-green)}
.bt-ext-topic-dot-warn{background:var(--bt-star)}
.bt-ext-pane-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 18px;border-bottom:.5px solid var(--bt-line);background:var(--bt-main);flex:none;min-height:54px;box-sizing:border-box}
.bt-ext-pane-title-wrap{display:flex;align-items:center;gap:10px;min-width:0;flex:1 1 auto}
.bt-ext-pane-titles{min-width:0;flex:1 1 auto}
.bt-ext-pane-title-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.bt-ext-pane-title{font-size:14px;line-height:20px;font-weight:650;color:var(--bt-ink);overflow-wrap:anywhere}
.bt-ext-pane-log{display:flex;flex-direction:column;gap:10px;padding-top:16px}
.bt-ext-tool{display:flex;align-items:center;gap:8px;padding:6px 10px;align-self:flex-start}
.bt-ext-tool .dsb-tool-name{font-weight:600;font-family:var(--bt-mono);font-size:11.5px;color:var(--bt-ink)}
.bt-ext-tool .dsb-tool-sum{color:var(--bt-ink-2);font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1 1 auto;min-width:0}
.bt-ext-tool .dsb-tool-meta{color:var(--bt-ink-3);font-size:11px;flex:none}
.bt-ext-pane-foot{display:flex;justify-content:center;padding:10px 18px 16px;flex:none;background:var(--bt-main)}
.bt-ext-ro-bar{width:100%;max-width:var(--bt-chat-w,748px);padding:9px 14px;border-radius:12px;background:var(--bt-hover);border:.5px solid var(--bt-line);color:var(--bt-ink-2);font-size:12px;line-height:17px;box-sizing:border-box}
`
