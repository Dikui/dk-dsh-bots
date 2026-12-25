import { accessErrorText } from './gateway-feedback.js'
// Read-only viewer for isolated external Bot conversations, shared between
// Settings -> External Access and each external Bot's Details drawer.
import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { Dialog } from './ui/dialog.js'
import { EmptyState, StatusAlert } from './ui/controls.js'
import { MarkdownText } from './dsh-primitives.js'
import { ChevronRightIcon, CloseIcon, RefreshIcon } from './icons.js'
import { dateLocale, mdLabels, t } from './i18n.js'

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

const POLL_INTERVAL_MS = 3000
const PAGE_LIMIT = 50

function itemKey(item) {
  if (item?.id !== undefined && item?.id !== null && String(item.id) !== '') return String(item.id)
  return `${item?.sessionId ?? ''}:${item?.kind ?? ''}:${item?.seq ?? ''}:${item?.text ?? ''}`
}

function mergeItems(prev, next, prepend = false) {
  const a = Array.isArray(prev) ? prev : []
  const b = Array.isArray(next) ? next : []
  if (b.length === 0) return a
  const combined = prepend ? [...b, ...a] : [...a, ...b]
  const seen = new Set()
  const out = []
  for (const item of combined) {
    if (!item) continue
    const key = itemKey(item)
    if (seen.has(key)) continue
    seen.add(key)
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
                return h('div', { key, className: 'bt-ext-msg bt-ext-msg-user', 'data-ext-msg': 'user' },
                  h('div', { className: 'bt-ext-msg-head' },
                    h('span', { className: 'bt-ext-msg-role' }, displayCaller || t('Caller')),
                    stamp ? h('span', { className: 'bt-ext-msg-time' }, stamp) : null),
                  item.imageCount > 0
                    ? h('div', { className: 'bt-set-hint' }, t('{count} images attached', { count: item.imageCount }))
                    : null,
                  item.text ? h('div', { className: 'bt-ext-msg-text' }, item.text) : null)
              }
              return h('div', { key, className: 'bt-ext-msg bt-ext-msg-bot', 'data-ext-msg': 'bot' },
                h('div', { className: 'bt-ext-msg-head' },
                  h('span', { className: 'bt-ext-msg-role' }, resolvedBotName),
                  stamp ? h('span', { className: 'bt-ext-msg-time' }, stamp) : null),
                h('div', { className: 'bt-ext-msg-md' },
                  h(MarkdownText, { text: item.text || '', labels: mdLabels(), variant: 'compact' })))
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
                onClick: () => setViewing(entry),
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
`
