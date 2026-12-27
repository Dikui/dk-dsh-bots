// Private work items for a Bot: the panel where a person creates a work item or a
// Worker inside one, follows its runs, sends follow-ups and pauses, resumes, stops
// or deletes Workers. Everything here talks to the host only through
// `actions.workerSnapshot({ botId })` and `actions.workerCommand({ botId, ... })`;
// both answer `{ items, workers, runs }` (flat arrays) so a command can apply its
// returned snapshot without a second read. Read-only rosters keep the view but
// disable every mutation, including on hosts without local control.
import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { BotAvatar } from './mark.js'
import { ChevronRightIcon, CloseIcon, ListCheckIcon, MonitorIcon, PauseIcon, PlusIcon, RefreshIcon, ResumeIcon, SlidersIcon, StopIcon, TrashIcon } from './icons.js'
import { Dialog } from './ui/dialog.js'
import { Segmented, SelectMenu } from './ui/controls.js'
import { dateLocale, hostText, t } from './i18n.js'

export const WORKER_POLL_MS = 4000
export const MEMORY_EXCERPT_MAX = 1000
export const WorkerIcon = ListCheckIcon
const requiresDesktop = error => error?.code === 'bot/refused' && error.details?.reason === 'local-desktop-required'

const EMPTY_DRAFT = Object.freeze({ title: '', prompt: '', cwd: '', model: '', itemId: '', mode: 'read', isolate: false })
const EMPTY_SNAPSHOT = Object.freeze({ items: [], workers: [], runs: [] })

// Store item.status: open | active | done | closed. Only `closed` is an explicit close;
// open/active/done all belong to the Active section until the person closes the item.
const CLOSED_ITEM_STATUS = new Set(['closed'])
const FINAL_WORKER_STATUS = new Set(['done', 'completed', 'succeeded', 'success', 'failed', 'error', 'cancelled', 'canceled', 'stopped', 'deleted'])
const WORKER_STATUS_TEXT = {
  running: 'Running',
  active: 'Active',
  queued: 'Queued',
  pending: 'Pending',
  waiting: 'Waiting',
  created: 'Created',
  idle: 'Idle',
  paused: 'Paused',
  pausing: 'Pausing',
  stopping: 'Stopping',
  stopped: 'Stopped',
  done: 'Done',
  completed: 'Completed',
  succeeded: 'Completed',
  success: 'Completed',
  failed: 'Failed',
  error: 'Failed',
  cancelled: 'Cancelled',
  canceled: 'Cancelled',
  interrupted: 'Interrupted',
  deleted: 'Deleted',
}

let requestCounter = 0

export function newRequestId() {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
  } catch { /* fall through to a local id */ }
  requestCounter += 1
  return `worker-${Date.now().toString(36)}-${requestCounter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function lower(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function messageOf(error) {
  if (!error) return ''
  if (typeof error === 'string') return error
  if (typeof error.message === 'string' && error.message) return error.message
  if (typeof error.error === 'string' && error.error) return error.error
  return ''
}

function stamp(row) {
  const raw = row?.updatedAt ?? row?.createdAt
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function displayText(value) {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    const text = JSON.stringify(value, null, 2)
    return typeof text === 'string' ? text : String(value)
  } catch {
    return String(value)
  }
}

function hasText(value) {
  return value !== null && value !== undefined && displayText(value).trim() !== ''
}

function formatWhen(value) {
  if (value === null || value === undefined || value === '') return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  try {
    return new Intl.DateTimeFormat(dateLocale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date)
  } catch {
    return date.toISOString().slice(0, 16).replace('T', ' ')
  }
}

/**
 * Accept the flat snapshot envelope (and tolerate one wrapped in `snapshot`).
 * Returns null when the reply is not a usable snapshot, so callers refetch.
 */
export function normalizeSnapshot(raw) {
  if (!isRecord(raw)) return null
  const source = isRecord(raw.snapshot) && !Array.isArray(raw.items) && !Array.isArray(raw.workers) && !Array.isArray(raw.runs)
    ? raw.snapshot
    : raw
  if (!Array.isArray(source.items) || !Array.isArray(source.workers) || !Array.isArray(source.runs)) return null
  const snapshot = {
    items: source.items.filter(isRecord),
    workers: source.workers.filter(isRecord),
    runs: source.runs.filter(isRecord),
  }
  if (typeof source.limit === 'number' && Number.isFinite(source.limit)) snapshot.limit = source.limit
  return snapshot
}

export function itemIsClosed(item) {
  if (!isRecord(item)) return false
  if (item.closed === true || item.closedAt) return true
  return CLOSED_ITEM_STATUS.has(lower(item.status))
}

export function workerStatusKey(status) {
  return lower(status)
}

export function statusLabel(status) {
  const key = lower(status)
  if (!key) return ''
  const text = WORKER_STATUS_TEXT[key]
  return text ? t(text) : String(status)
}

export function isFinalWorkerStatus(status) {
  return FINAL_WORKER_STATUS.has(lower(status))
}

/** Which lifecycle buttons make sense for a Worker in this state. */
export function workerActions(status) {
  const key = lower(status)
  if (!key) return { pause: false, resume: false, stop: false }
  const resume = key === 'paused'
  const pause = !resume && key !== 'stopping' && !FINAL_WORKER_STATUS.has(key)
  const stop = !FINAL_WORKER_STATUS.has(key)
  return { pause, resume, stop }
}

export function modeLabel(mode) {
  const key = lower(mode)
  if (key === 'read') return t('Read only')
  if (key === 'write') return t('Read and write')
  return mode ? String(mode) : t('Not set')
}

/**
 * Group a snapshot for one Bot: items (newest first) with their Workers, split
 * into Active and Closed sections. Runs live in a Map keyed by Worker id.
 * Workers without a known item land in a trailing virtual "Other Workers" item.
 */
export function buildWorkGroups(snapshot, botId) {
  const source = snapshot ?? EMPTY_SNAPSHOT
  const belongs = (row) => botId === null || botId === undefined || row.botId === undefined || row.botId === null || row.botId === botId
  const items = (Array.isArray(source.items) ? source.items : []).filter((row) => isRecord(row) && belongs(row))
  const workers = (Array.isArray(source.workers) ? source.workers : []).filter((row) => isRecord(row) && belongs(row))
  const workerIds = new Set(workers.map((row) => row.id).filter((id) => id !== undefined && id !== null))
  const runsByWorker = new Map()
  for (const run of Array.isArray(source.runs) ? source.runs : []) {
    if (!isRecord(run) || !workerIds.has(run.workerId)) continue
    const list = runsByWorker.get(run.workerId)
    if (list) list.push(run)
    else runsByWorker.set(run.workerId, [run])
  }
  const newestFirst = (a, b) => stamp(b) - stamp(a) || String(a.id ?? '').localeCompare(String(b.id ?? ''))
  const sortedItems = [...items].sort(newestFirst)
  const sortedWorkers = [...workers].sort(newestFirst)
  const rows = sortedItems.map((item) => ({
    item,
    workers: sortedWorkers.filter((worker) => worker.itemId === item.id),
  }))
  const known = new Set(items.map((item) => item.id))
  const loose = sortedWorkers.filter((worker) => !known.has(worker.itemId))
  if (loose.length > 0) {
    rows.push({
      item: { id: null, virtual: true, title: t('Other Workers'), status: 'open' },
      workers: loose,
    })
  }
  return {
    active: rows.filter((row) => !itemIsClosed(row.item)),
    closed: rows.filter((row) => itemIsClosed(row.item)),
    runsByWorker,
    totalWorkers: workers.length,
  }
}

function memoryRunKey(workerId, runId) {
  return `${String(workerId)}\u0000${String(runId)}`
}

function excerptLength(value) {
  return Array.from(String(value ?? '')).length
}

function excerptPrefix(value) {
  const chars = Array.from(String(value ?? ''))
  return chars.length > MEMORY_EXCERPT_MAX ? chars.slice(0, MEMORY_EXCERPT_MAX).join('') : chars.join('')
}

function Banner({ tone, children, action }) {
  return h('div', { className: 'bt-wk-banner', 'data-tone': tone || 'info', role: tone === 'danger' ? 'alert' : 'status' },
    h('span', { className: 'bt-wk-banner-text' }, children),
    action || null)
}

function WorkerRow({
  worker, item, runs, expanded, confirming, soloBusy, readOnly, followDraft,
  memoryEditor, memoryError, memorySavedRuns,
  onToggle, onCommand, onAskDelete, onCancelDelete, onDelete, onFollowDraft, onFollow, onExpand,
  onMemoryOpen, onMemoryDraft, onMemoryCancel, onMemoryConfirm,
}) {
  const key = workerStatusKey(worker.status)
  const title = worker.title || worker.name || t('Worker')
  const controls = workerActions(worker.status)
  const locked = readOnly || soloBusy
  const canToggle = worker.id !== undefined && worker.id !== null
  const folder = worker.cwd || item?.cwd
  const model = worker.model || item?.model
  const mode = worker.mode || item?.mode
  const isolate = typeof worker.isolate === 'boolean' ? worker.isolate : (typeof item?.isolate === 'boolean' ? item.isolate : undefined)
  const created = formatWhen(worker.createdAt ?? item?.createdAt)
  const updated = formatWhen(worker.updatedAt ?? item?.updatedAt)
  const followText = followDraft ?? ''
  const followId = `bt-wk-follow-${String(worker.id ?? 'worker')}`
  const runningRun = runs.some((run) => lower(run.status) === 'running')
  const followAllowed = !itemIsClosed(item) && lower(worker.status) !== 'stopped' && lower(worker.status) !== 'deleted'

  const details = []
  if (folder) details.push({ label: t('Folder'), value: String(folder) })
  else details.push({ label: t('Folder'), value: t('Not set') })
  details.push({ label: t('Mode'), value: modeLabel(mode) })
  details.push({ label: t('Model'), value: model ? String(model) : t('Not set') })
  if (isolate !== undefined) details.push({ label: t('Git worktree'), value: isolate ? t('Yes') : t('No') })
  if (created) details.push({ label: t('Created'), value: created })
  if (updated) details.push({ label: t('Updated'), value: updated })

  const waitingForResult = (run, i) => {
    const runKey = lower(run.status)
    if (runKey) return runKey === 'queued' || runKey === 'running'
    return i === runs.length - 1 && !isFinalWorkerStatus(worker.status)
  }

  return h('div', { className: 'bt-wk-worker', 'data-status': key || undefined, 'data-worker-id': worker.id ?? undefined },
    h('div', { className: 'bt-wk-worker-head' },
      h('button', {
        type: 'button', className: 'bt-wk-worker-toggle', 'aria-expanded': Boolean(expanded), disabled: !canToggle,
        title: expanded ? t('Hide details') : t('Show details'), onClick: () => canToggle && onToggle(worker.id),
      },
      h(ChevronRightIcon),
      h('span', { className: 'bt-wk-worker-title' }, title),
      runs.length > 1 ? h('span', { className: 'bt-wk-count', title: t('Runs') }, `${runs.filter(run => isFinalWorkerStatus(run.status)).length}/${runs.length}`) : null,
      worker.status ? h('span', { className: 'bt-wk-status', 'data-status': key || undefined }, statusLabel(worker.status)) : null),
      h('div', { className: 'bt-wk-worker-acts' },
        controls.pause ? h('button', {
          type: 'button', className: 'bt-icon-btn bt-wk-act', 'aria-label': t('Pause queue'), title: t('Pause after the current run finishes; queued runs stay queued'),
          disabled: locked, onClick: () => onCommand('pause', worker.id),
        }, h(PauseIcon)) : null,
        controls.resume ? h('button', {
          type: 'button', className: 'bt-icon-btn bt-wk-act', 'aria-label': t('Resume'), title: t('Resume the queue'),
          disabled: locked, onClick: () => onCommand('resume', worker.id),
        }, h(ResumeIcon)) : null,
        controls.stop ? h('button', {
          type: 'button', className: 'bt-icon-btn bt-wk-act', 'aria-label': t('Stop'), title: t('Abort the current run and cancel queued runs'),
          disabled: locked, onClick: () => onCommand('stop', worker.id),
        }, h(StopIcon)) : null,
        h('button', {
          type: 'button', className: 'bt-icon-btn bt-wk-act bt-wk-act-danger', 'aria-label': t('Delete'),
          title: runningRun ? t('Wait for the running run to finish before deleting this Worker.') : t('Delete this Worker'),
          disabled: locked || !canToggle || runningRun, onClick: () => onAskDelete(worker.id),
        }, h(TrashIcon)))),
    confirming ? h('div', { className: 'bt-wk-confirm', role: 'alert' },
      h('span', null, t('Delete this Worker?')),
      h('div', { className: 'bt-wk-confirm-acts' },
        h('button', { type: 'button', className: 'bt-wk-btn bt-wk-btn-sm', disabled: soloBusy, onClick: onCancelDelete }, t('Cancel')),
        h('button', { type: 'button', className: 'bt-wk-btn bt-wk-btn-sm', 'data-tone': 'danger', disabled: locked || runningRun, onClick: () => onDelete(worker.id) }, t('Delete')))) : null,
    expanded ? h('div', { className: 'bt-wk-details' },
      h('details', { className: 'bt-wk-config' },
        h('summary', null, [modeLabel(mode), folder, model].filter(Boolean).join(' · ')),
        h('dl', { className: 'bt-wk-dl' },
        details.map((row) => h('div', { key: row.label, className: 'bt-wk-dl-row' },
          h('dt', null, row.label),
          h('dd', null, row.value))))),
      h('div', { className: 'bt-wk-runs' },
        h('h3', { className: 'bt-wk-sr' }, t('Runs')),
        runs.length === 0
          ? h('p', { className: 'bt-wk-empty-line' }, t('No runs yet.'))
          : runs.map((run, index) => {
              const result = run.result
              const hasResult = hasText(result)
              const waiting = !hasResult && waitingForResult(run, index)
              const memoryEligible = workerStatusKey(run.status) === 'completed' && hasResult
                && worker.id !== undefined && worker.id !== null && run.id !== undefined && run.id !== null
              const runMemoryKey = memoryEligible ? memoryRunKey(worker.id, run.id) : null
              const editorOpen = Boolean(memoryEligible && memoryEditor
                && memoryEditor.workerId === worker.id && memoryEditor.runId === run.id)
              const memorySaved = Boolean(memoryEligible && memorySavedRuns && memorySavedRuns[runMemoryKey])
              return h('div', { key: run.id ?? `${worker.id ?? 'worker'}:${index}`, className: 'bt-wk-run', 'data-status': workerStatusKey(run.status) || undefined },
                run.status ? h('div', { className: 'bt-wk-run-head' },
                  h('span', { className: 'bt-wk-run-label' }, formatWhen(run.createdAt ?? run.startedAt) || t('Run')),
                  h('span', { className: 'bt-wk-status', 'data-status': workerStatusKey(run.status) || undefined }, statusLabel(run.status))) : null,
                hasText(run.prompt) ? h('div', { className: 'bt-wk-run-row' },
                  h('span', { className: 'bt-wk-run-label' }, t('Prompt')),
                  h('div', { className: 'bt-wk-run-text' }, displayText(run.prompt))) : null,
                h('div', { className: 'bt-wk-run-row' },
                  h('span', { className: 'bt-wk-run-label' }, t('Result')),
                  h('div', { className: 'bt-wk-run-text', 'data-empty': !hasResult || undefined },
                    hasResult ? displayText(result) : waiting ? t('Waiting for a result…') : t('No result yet'))),
                memoryEligible ? (memorySaved
                  ? h('p', { className: 'bt-wk-memory-saved', role: 'status' }, t('Saved to project memory.'))
                  : editorOpen
                    ? h(Dialog, { label: t('Save as project memory'), size: 'sm', busy: soloBusy, onClose: onMemoryCancel },
                      h('div', { className: 'bt-wk-memory', role: 'group', 'aria-label': t('Save as project memory') },
                        h('strong', null, t('Save as project memory')),
                        h('p', { className: 'bt-wk-memory-note' }, t('Only Workers of this Bot in the same project can read this memory.')),
                        h('label', { className: 'bt-wk-field' },
                          h('span', null, t('Memory excerpt')),
                          h('textarea', {
                            className: 'bt-wk-area bt-wk-memory-input', rows: 4, value: memoryEditor.excerpt,
                            maxLength: MEMORY_EXCERPT_MAX, disabled: locked, 'aria-label': t('Memory excerpt'),
                            onChange: (event) => onMemoryDraft(worker.id, run.id, event?.target?.value ?? ''),
                          })),
                        h('span', { className: 'bt-wk-memory-count' }, `${excerptLength(memoryEditor.excerpt)}/${MEMORY_EXCERPT_MAX}`),
                        memoryError ? h('p', { className: 'bt-wk-err', role: 'alert' }, memoryError) : null,
                        h('div', { className: 'bt-wk-memory-acts' },
                          h('button', { type: 'button', className: 'bt-wk-btn bt-wk-btn-sm', disabled: locked, onClick: onMemoryCancel }, t('Cancel')),
                          h('button', {
                            type: 'button', className: 'bt-wk-btn bt-wk-btn-sm', 'data-tone': 'primary',
                            disabled: locked || (memoryEditor.excerpt ?? '').trim() === '',
                            onClick: () => onMemoryConfirm(worker.id, run.id, run.result, memoryEditor.excerpt),
                          }, t('Save memory')))))
                    : h('button', {
                        type: 'button', className: 'bt-wk-btn bt-wk-btn-sm bt-wk-memory-open', disabled: locked,
                        onClick: () => onMemoryOpen(worker.id, run.id, run.result),
                      }, t('Save as project memory'))) : null)
            })),
      h('form', { className: 'bt-wk-follow', onSubmit: (event) => { event?.preventDefault?.(); onFollow(worker.id) } },
        h('label', { className: 'bt-wk-sr', htmlFor: followId }, t('Follow-up prompt')),
        h('textarea', {
          id: followId, className: 'bt-wk-area bt-wk-follow-input', rows: 2, value: followText,
          placeholder: t('Follow up…'), disabled: locked || !followAllowed,
          onChange: (event) => onFollowDraft(worker.id, event?.target?.value ?? ''),
          onKeyDown: (event) => {
            if (event?.key !== 'Enter' || event?.shiftKey) return
            if (event?.isComposing || event?.nativeEvent?.isComposing) return
            if (event?.metaKey || event?.ctrlKey) {
              event.preventDefault?.()
              onFollow(worker.id)
            }
          },
          onFocus: () => { if (canToggle && !expanded) onExpand(worker.id) },
        }),
        h('button', { type: 'submit', className: 'bt-wk-btn bt-wk-btn-sm', disabled: locked || !followAllowed || followText.trim() === '' }, t('Send')))) : null)
}

/** Sidebar / rail entry beside Inbox. */
export function WorkerEntry({ open = false, rail = false, onClick }) {
  const label = t('Work items')
  return h('button', {
    type: 'button', className: 'bt-round bt-wk-trigger', 'aria-label': label, title: label,
    'aria-current': open ? 'page' : undefined, 'data-rail': rail || undefined,
    onClick: () => onClick?.(),
  }, h(WorkerIcon),
  !rail ? h('span', { className: 'bt-side-label' }, label) : null,
  !rail && typeof window !== 'undefined' && !window.dshDesktop ? h('span', { className: 'bt-wk-hint' }, t('Desktop')) : null)
}

export function WorkerPane({ paneLeft, modal = false, roster, actions, initialBotId = null }) {
  const bots = Array.isArray(roster?.bots) ? roster.bots.filter(isRecord) : []
  const readOnly = Boolean(roster?.readOnly)
  const [selectedBot, setSelectedBot] = useState(initialBotId || null)
  const activeBot = bots.find((bot) => bot.id === selectedBot)
    || bots.find((bot) => bot.id === roster?.mainBotId)
    || bots[0]
    || null
  const activeBotId = activeBot?.id ?? null

  const [snapshot, setSnapshot] = useState(null)
  const [desktopOnly, setDesktopOnly] = useState(false)
  const [phase, setPhase] = useState('loading')
  const [loadError, setLoadError] = useState(null)
  const [cmdError, setCmdError] = useState(null)
  const [busy, setBusy] = useState(null)
  const [expanded, setExpanded] = useState([])
  const [selectedItem, setSelectedItem] = useState(undefined)
  const [confirmDelete, setConfirmDelete] = useState(null)
  const [followDrafts, setFollowDrafts] = useState({})
  const [createOpen, setCreateOpen] = useState(false)
  const [draft, setDraft] = useState(EMPTY_DRAFT)
  const [formError, setFormError] = useState(null)
  const [limitEdit, setLimitEdit] = useState(null)
  const [localLimit, setLocalLimit] = useState(3)
  const [memoryEditor, setMemoryEditor] = useState(null)
  const [memoryError, setMemoryError] = useState(null)
  const [memorySaved, setMemorySaved] = useState({})

  const actionsRef = useRef(actions)
  actionsRef.current = actions
  const rosterRef = useRef(roster)
  rosterRef.current = roster
  const activeBotRef = useRef(activeBotId)
  activeBotRef.current = activeBotId
  const busyRef = useRef(null)
  const aliveRef = useRef(false)
  const seqRef = useRef(0)

  useEffect(() => {
    if (desktopOnly) return
    const seq = ++seqRef.current
    const botId = activeBotId
    aliveRef.current = true
    busyRef.current = null
    setBusy(null)
    setSnapshot(null)
    setPhase('loading')
    setLoadError(null)
    setCmdError(null)
    setFormError(null)
    setCreateOpen(false)
    setDraft(d => (d === EMPTY_DRAFT ? d : { ...EMPTY_DRAFT }))
    setExpanded([])
    setSelectedItem(undefined)
    setConfirmDelete(null)
    setFollowDrafts({})
    setLimitEdit(null)
    setLocalLimit(3)
    setMemoryEditor(null)
    setMemoryError(null)
    setMemorySaved({})

    if (!botId) {
      setPhase('ready')
      return () => { aliveRef.current = false }
    }
    if (typeof actionsRef.current?.workerSnapshot !== 'function' || typeof actionsRef.current?.workerCommand !== 'function') {
      setPhase('ready')
      setLoadError(t('Work items are not available.'))
      return () => { aliveRef.current = false }
    }

    let cancelled = false
    const live = () => !cancelled && seqRef.current === seq
    const load = async (silent) => {
      if (!live()) return
      try {
        const reply = await actionsRef.current.workerSnapshot({ botId })
        if (!live()) return
        const next = normalizeSnapshot(reply)
        if (!next) throw new Error(t('Could not load work items.'))
        setSnapshot(next)
        setPhase('ready')
        setLoadError(null)
      } catch (error) {
        if (!live()) return
        if (requiresDesktop(error)) return setDesktopOnly(true)
        if (silent) return
        setPhase('ready')
        setLoadError(messageOf(error) || t('Could not load work items.'))
      }
    }
    void load(false)
    const tick = () => {
      if (!live() || busyRef.current) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void load(true)
    }
    const timer = setInterval(tick, WORKER_POLL_MS)
    const onFocus = () => { if (!busyRef.current) void load(true) }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('focus', onFocus)
    return () => {
      cancelled = true
      aliveRef.current = false
      clearInterval(timer)
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') window.removeEventListener('focus', onFocus)
    }
  }, [activeBotId, desktopOnly])

  const patch = (field) => (event) => {
    const value = event?.target?.value
    if (field === 'title' || field === 'prompt') setFormError(null)
    setDraft(d => ({ ...d, [field]: value === undefined || value === null ? '' : value }))
  }

  const runCommand = useCallback(async (command, key) => {
    if (busyRef.current || rosterRef.current?.readOnly) return false
    const botId = activeBotRef.current
    const call = actionsRef.current?.workerCommand
    if (!botId) return false
    if (typeof call !== 'function') {
      setCmdError(t('Work items are not available.'))
      return false
    }
    const ticket = {}
    busyRef.current = ticket
    setBusy(key)
    setCmdError(null)
    try {
      const reply = await call({ ...command, botId })
      if (!aliveRef.current || activeBotRef.current !== botId) return false
      let next = normalizeSnapshot(reply)
      if (!next) {
        const fresh = await actionsRef.current?.workerSnapshot?.({ botId })
        if (!aliveRef.current || activeBotRef.current !== botId) return false
        next = normalizeSnapshot(fresh)
      }
      if (next) {
        setSnapshot(next)
        setPhase('ready')
        setLoadError(null)
        return true
      }
      throw new Error(t('Could not load work items.'))
    } catch (error) {
      if (aliveRef.current && activeBotRef.current === botId) {
        if (requiresDesktop(error)) setDesktopOnly(true)
        else setCmdError(messageOf(error) || t('Request failed.'))
      }
      return false
    } finally {
      if (busyRef.current === ticket) {
        busyRef.current = null
        if (aliveRef.current) setBusy(null)
      }
    }
  }, [])

  const refresh = useCallback(async () => {
    const botId = activeBotRef.current
    if (!botId || busyRef.current || typeof actionsRef.current?.workerSnapshot !== 'function') return
    const ticket = {}
    busyRef.current = ticket
    setBusy('refresh')
    setLoadError(null)
    try {
      const reply = await actionsRef.current.workerSnapshot({ botId })
      if (!aliveRef.current || activeBotRef.current !== botId) return
      const next = normalizeSnapshot(reply)
      if (!next) throw new Error(t('Could not load work items.'))
      setSnapshot(next)
      setPhase('ready')
    } catch (error) {
      if (aliveRef.current && activeBotRef.current === botId) {
        if (requiresDesktop(error)) setDesktopOnly(true)
        else setLoadError(messageOf(error) || t('Could not load work items.'))
      }
    } finally {
      if (busyRef.current === ticket) {
        busyRef.current = null
        if (aliveRef.current) setBusy(null)
      }
    }
  }, [])

  const toggleExpanded = (workerId) => {
    setExpanded(prev => prev.includes(workerId) ? prev.filter(id => id !== workerId) : [...prev, workerId])
  }
  const expandWorker = (workerId) => {
    setExpanded(prev => prev.includes(workerId) ? prev : [...prev, workerId])
  }

  const closeCreate = () => {
    if (busyRef.current) return
    setCreateOpen(false)
    setDraft(EMPTY_DRAFT)
    setFormError(null)
  }
  const toggleCreate = () => {
    if (busyRef.current || readOnly) return
    setFormError(null)
    if (createOpen) {
      setCreateOpen(false)
      setDraft(EMPTY_DRAFT)
    } else {
      setDraft(EMPTY_DRAFT)
      setCreateOpen(true)
    }
  }
  const openCreateForItem = (itemId) => {
    if (busyRef.current || readOnly) return
    setDraft({ ...EMPTY_DRAFT, itemId })
    setFormError(null)
    setCreateOpen(true)
  }

  const submitCreate = async (event) => {
    event?.preventDefault?.()
    if (readOnly || busyRef.current) return
    const title = draft.title.trim()
    const prompt = draft.prompt.trim()
    if (!title || !prompt) {
      setFormError(t('Enter a title and a prompt.'))
      return
    }
    const payload = {
      action: 'create', title, prompt,
      mode: draft.mode === 'write' ? 'write' : 'read',
      requestId: newRequestId(),
    }
    if (draft.cwd.trim()) payload.cwd = draft.cwd.trim()
    if (draft.model.trim()) payload.model = draft.model.trim()
    if (draft.itemId) payload.itemId = draft.itemId
    if (payload.mode === 'write') payload.isolate = draft.isolate === true
    const ok = await runCommand(payload, 'create')
    if (ok) {
      setSelectedItem(payload.itemId)
      setDraft(EMPTY_DRAFT)
      setCreateOpen(false)
      setFormError(null)
    }
  }

  const sendFollow = async (workerId) => {
    if (workerId === undefined || workerId === null || readOnly || busyRef.current) return
    const prompt = (followDrafts[workerId] ?? '').trim()
    if (!prompt) return
    const ok = await runCommand({ action: 'send', workerId, prompt, requestId: newRequestId() }, `send:${workerId}`)
    if (ok) setFollowDrafts(prev => ({ ...prev, [workerId]: '' }))
  }

  const workerAction = async (action, workerId) => {
    if (workerId === undefined || workerId === null || readOnly || busyRef.current) return
    await runCommand({ action, workerId }, `${action}:${workerId}`)
  }

  const deleteWorker = async (workerId) => {
    if (workerId === undefined || workerId === null || readOnly || busyRef.current) return
    const ok = await runCommand({ action: 'delete', workerId }, `delete:${workerId}`)
    if (ok) {
      setConfirmDelete(null)
      setExpanded(prev => prev.filter(id => id !== workerId))
      setMemoryEditor(prev => (prev && prev.workerId === workerId ? null : prev))
      setFollowDrafts(prev => {
        if (!(workerId in prev)) return prev
        const next = { ...prev }
        delete next[workerId]
        return next
      })
    }
  }

  const closeItem = async (itemId) => {
    if (itemId === undefined || itemId === null || readOnly || busyRef.current) return
    const ok = await runCommand({ action: 'close', itemId }, `close:${itemId}`)
    if (ok) {
      setDraft(d => (d.itemId === itemId ? { ...d, itemId: '' } : d))
      setConfirmDelete(null)
    }
  }

  const openMemory = (workerId, runId, text) => {
    if (readOnly || busyRef.current) return
    if (workerId === undefined || workerId === null || runId === undefined || runId === null) return
    setMemoryError(null)
    setMemoryEditor({ workerId, runId, excerpt: excerptPrefix(text) })
  }

  const updateMemory = (workerId, runId, value) => {
    if (readOnly || busyRef.current) return
    setMemoryError(null)
    setMemoryEditor(prev => (prev && prev.workerId === workerId && prev.runId === runId
      ? { ...prev, excerpt: String(value ?? '') }
      : prev))
  }

  const cancelMemory = () => {
    if (busyRef.current) return
    setMemoryEditor(null)
    setMemoryError(null)
  }

  const confirmMemory = async (workerId, runId, originalText, excerpt) => {
    if (workerId === undefined || workerId === null || runId === undefined || runId === null || readOnly || busyRef.current) return
    const value = String(excerpt ?? '')
    if (!value.trim()) { setMemoryError(t('Enter a memory excerpt.')); return }
    if (excerptLength(value) > MEMORY_EXCERPT_MAX) { setMemoryError(t('The excerpt must be at most 1000 characters.')); return }
    if (!String(originalText ?? '').includes(value)) { setMemoryError(t('The excerpt must be a continuous part of the run result.')); return }
    const ok = await runCommand({ action: 'approveMemory', workerId, runId, excerpt: value }, `memory:${runId}`)
    if (ok) {
      setMemorySaved(prev => ({ ...prev, [memoryRunKey(workerId, runId)]: true }))
      setMemoryEditor(null)
      setMemoryError(null)
    }
  }

  const applyLimit = async () => {
    const value = Number(limitEdit !== null ? limitEdit : (serverLimit ?? localLimit))
    if (!Number.isInteger(value) || value < 1) return
    const ok = await runCommand({ action: 'limit', limit: value }, 'limit')
    if (ok) {
      setLocalLimit(value)
      setLimitEdit(null)
    }
  }

  const pickBot = (botId) => {
    if (botId === activeBotId) return
    setSelectedBot(botId)
  }

  const groups = buildWorkGroups(snapshot, activeBotId)
  const serverLimit = typeof snapshot?.limit === 'number' && Number.isFinite(snapshot.limit) ? snapshot.limit : null
  const limitText = limitEdit !== null ? limitEdit : String(serverLimit ?? localLimit)
  const parsedLimit = Number(limitText)
  const limitValid = Number.isInteger(parsedLimit) && parsedLimit >= 1
  const locked = readOnly || Boolean(busy)
  const channelMissing = typeof actions?.workerSnapshot !== 'function' || typeof actions?.workerCommand !== 'function'
  const openItems = groups.active.map(row => row.item).filter(item => item && !item.virtual && item.id !== undefined && item.id !== null)
  const hasAny = groups.active.length > 0 || groups.closed.length > 0
  const rows = [...groups.active, ...groups.closed]
  const current = rows.find(row => row.item.id === selectedItem) ?? rows[0]
  const currentId = current?.item.id
  // Pin the initial choice: polling can reorder items while reading a run.
  useEffect(() => {
    if (currentId !== undefined && currentId !== selectedItem) setSelectedItem(currentId)
  }, [currentId, selectedItem])

  const navigation = (list, label) => list.length ? h('details', { open: true, className: 'bt-wk-nav-group' },
    h('summary', null, label, ' · ', list.length),
    list.map(({ item, workers }) => h('button', {
      key: item.id ?? '__other__', type: 'button', className: 'bt-wk-choice',
      'aria-current': item === current?.item ? 'page' : undefined,
      'data-closed': itemIsClosed(item) || undefined,
      onClick: () => { setSelectedItem(item.id); setConfirmDelete(null) },
    }, h('span', null, item.title || t('Untitled work item')), h('small', null, workers.length)))) : null

  const renderItem = ({ item, workers }) => {
    const virtual = item.virtual === true || item.id === undefined || item.id === null
    const closed = itemIsClosed(item)
    const pendingRuns = workers.some((worker) => (groups.runsByWorker.get(worker.id) ?? []).some((run) => {
      const key = workerStatusKey(run.status)
      return key === 'queued' || key === 'running'
    }))
    return h('section', {
      key: item.id ?? '__other__', className: 'bt-wk-item', 'data-closed': closed || undefined, 'data-item-id': item.id ?? undefined,
      'aria-label': item.title || t('Untitled work item'), hidden: current?.item !== item,
    },
    h('div', { className: 'bt-wk-item-head' },
      h('div', { className: 'bt-wk-item-title-wrap' },
        h('h2', { className: 'bt-wk-item-title' }, item.title || t('Untitled work item')),
        h('span', { className: 'bt-wk-meta' }, [t('{count} Workers', { count: workers.length }), closed && t('Closed'), formatWhen(item.updatedAt)].filter(Boolean).join(' · '))),
      h('div', { className: 'bt-wk-item-acts' },
        !virtual && !closed ? h('button', {
          type: 'button', className: 'bt-wk-btn bt-wk-btn-sm', disabled: locked,
          onClick: () => openCreateForItem(item.id),
        }, t('Add Worker')) : null,
        !virtual && !closed ? h('button', {
          type: 'button', className: 'bt-wk-btn bt-wk-btn-sm', disabled: locked || pendingRuns,
          title: pendingRuns ? t('Wait for or stop queued runs before closing this item.') : undefined,
          onClick: () => closeItem(item.id),
        }, t('Close item')) : null)),
    workers.length === 0
      ? h('p', { className: 'bt-wk-empty-line' }, t('No Workers yet'))
      : h('div', { className: 'bt-wk-workers', role: 'list' },
          workers.map(worker => h('div', { key: worker.id ?? worker.title, role: 'listitem', className: 'bt-wk-worker-slot' },
            h(WorkerRow, {
              worker, item, runs: groups.runsByWorker.get(worker.id) ?? [],
              expanded: expanded.includes(worker.id),
              confirming: confirmDelete === worker.id && worker.id !== undefined && worker.id !== null,
              soloBusy: Boolean(busy), readOnly,
              followDraft: followDrafts[worker.id] ?? '',
              onToggle: toggleExpanded,
              onCommand: workerAction,
              onAskDelete: (id) => { if (!locked && id !== undefined && id !== null) setConfirmDelete(id) },
              onCancelDelete: () => setConfirmDelete(null),
              onDelete: deleteWorker,
              onFollowDraft: (id, value) => setFollowDrafts(prev => ({ ...prev, [id]: value })),
              onFollow: sendFollow,
              onExpand: expandWorker,
              memoryEditor,
              memoryError,
              memorySavedRuns: memorySaved,
              onMemoryOpen: openMemory,
              onMemoryDraft: updateMemory,
              onMemoryCancel: cancelMemory,
              onMemoryConfirm: confirmMemory,
            })))))
  }

  return h('div', { className: 'bt-pane bt-wk-pane', style: { left: paneLeft } },
    h(Dialog, {
      variant: 'sheet', local: true, ariaModal: Boolean(modal), focusTrap: false, label: t('Work items'),
      onClose: () => actionsRef.current?.closeWorkers?.(), className: 'bt-wk-page',
    },
    h('header', { className: 'bt-wk-top', 'data-window-drag': true, 'data-desktop-only': desktopOnly || undefined },
      h('div', { className: 'bt-wk-top-in' },
        h('div', { className: 'bt-wk-head-row' },
          h('div', { className: 'bt-wk-head-left' },
            h('h1', null, t('Work items')),
            h('p', { className: 'bt-wk-sr' }, t('Private work items, Workers and run history for this Bot.'))),
          h('div', { className: 'bt-wk-head-acts' },
            !desktopOnly && snapshot ? h('button', { type: 'button', className: 'bt-wk-btn', 'data-tone': 'primary',
              disabled: locked || !activeBotId, onClick: toggleCreate }, h(PlusIcon), t('New work item')) : null,
            !desktopOnly ? h('button', {
              type: 'button', className: 'bt-icon-btn', 'aria-label': t('Refresh'), title: t('Refresh'),
              disabled: Boolean(busy) || !activeBotId || phase !== 'ready', onClick: () => { void refresh() },
            }, h(RefreshIcon)) : null,
            h('button', {
              type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close'), title: t('Close'),
              onClick: () => actionsRef.current?.closeWorkers?.(),
            }, h(CloseIcon)))))),
    desktopOnly ? h('div', { className: 'bt-wk-desktop', role: 'status' },
      h('span', null, h(MonitorIcon)),
      h('h2', null, t('Work items are only available in the local desktop app')),
      h('p', null, t('Open DK Bots in the DeepSeek Harness desktop app on this computer and select “Work items”.')),
      h('button', { type: 'button', className: 'bt-wk-btn', 'data-tone': 'primary', onClick: () => actionsRef.current?.closeWorkers?.() }, t('Back to chat')))
    : h('div', { className: 'bt-wk-scroll' },
      h('nav', { className: 'bt-wk-nav', 'aria-label': t('Work items') },
        bots.length > 0 ? h('div', { className: 'bt-wk-bots', role: 'group', 'aria-label': t('Bot') },
          bots.map(bot => h('button', {
            key: bot.id, type: 'button', className: 'bt-wk-pill', 'aria-pressed': bot.id === activeBotId,
            'aria-label': bot.name || bot.id, title: bot.name || bot.id,
            onClick: () => pickBot(bot.id),
          }, h(BotAvatar, { bot, size: 26 }), h('span', { className: 'bt-wk-pill-name' }, bot.name || bot.id)))) : null,
        navigation(groups.active, t('Active')),
        navigation(groups.closed, t('Closed')),
        snapshot ? h('details', { className: 'bt-wk-settings' },
          h('summary', null, h(SlidersIcon), t('Concurrency limit')),
          h('div', { className: 'bt-wk-limit' },
            h('input', {
              type: 'number', min: 1, step: 1, value: limitText, 'aria-label': t('Concurrency limit'),
              className: 'bt-wk-num', disabled: locked,
              onChange: (event) => setLimitEdit(event?.target?.value ?? ''),
            }),
            h('button', {
              type: 'button', className: 'bt-wk-btn bt-wk-btn-sm',
              disabled: locked || !limitValid || limitEdit === null || limitEdit === String(serverLimit ?? localLimit),
              onClick: () => { void applyLimit() },
            }, t('Apply')))) : null),
      h('div', { className: 'bt-wk-stage' },
        readOnly ? h('div', { className: 'bt-wk-banner', 'data-tone': 'info', role: 'status' }, t('Read-only: work items cannot be changed.')) : null,
        cmdError ? h(Banner, {
          tone: 'danger',
          action: h('button', { type: 'button', className: 'bt-wk-btn bt-wk-btn-sm', onClick: () => setCmdError(null) }, t('Dismiss')),
        }, hostText(cmdError)) : null,
        loadError && snapshot ? h(Banner, {
          tone: 'danger',
          action: h('button', { type: 'button', className: 'bt-wk-btn bt-wk-btn-sm', disabled: Boolean(busy), onClick: () => { void refresh() } }, t('Retry')),
        }, hostText(loadError)) : null,
        !activeBotId
          ? h('p', { className: 'bt-wk-state', role: 'status' }, t('No Bot is available yet.'))
          : !snapshot && phase === 'loading'
            ? h('p', { className: 'bt-wk-state', role: 'status' }, t('Loading…'))
            : !snapshot && loadError
              ? channelMissing
                ? h('p', { className: 'bt-wk-state', role: 'status' }, t('Work items are not available.'))
                : h('div', { className: 'bt-wk-state bt-wk-state-error', role: 'alert' },
                  h('strong', null, t('Could not load work items.')),
                  h('p', null, hostText(loadError)),
                  h('button', { type: 'button', className: 'bt-wk-btn', disabled: Boolean(busy), onClick: () => { void refresh() } }, t('Retry')))
              : snapshot ? h('div', { className: 'bt-wk-body' },
                  createOpen ? h(Dialog, { label: draft.itemId ? t('Add Worker') : t('New work item'), busy: Boolean(busy), onClose: closeCreate },
                    h('form', { className: 'bt-wk-form', 'aria-label': t('New work item'), onSubmit: submitCreate },
                    h('div', { className: 'bt-wk-form-head' },
                      h('strong', null, draft.itemId ? t('Add Worker') : t('New work item')),
                      h('button', {
                        type: 'button', className: 'bt-icon-btn', 'aria-label': t('Cancel'), title: t('Cancel'),
                        disabled: Boolean(busy), onClick: closeCreate,
                      }, h(CloseIcon))),
                    h('label', { className: 'bt-wk-field' },
                      h('span', null, draft.itemId ? t('Worker title') : t('Work item title')),
                      h('input', {
                        type: 'text', name: 'title', className: 'bt-wk-input', value: draft.title,
                        placeholder: t('What should this Worker do?'), disabled: locked, onChange: patch('title'),
                      })),
                    h('label', { className: 'bt-wk-field' },
                      h('span', null, t('Prompt')),
                      h('textarea', {
                        name: 'prompt', className: 'bt-wk-area', rows: 3, value: draft.prompt,
                        placeholder: t('Describe the task for the Worker'), disabled: locked, onChange: patch('prompt'),
                      })),
                    h('div', { className: 'bt-wk-grid' },
                      h('label', { className: 'bt-wk-field' },
                        h('span', null, t('Working folder (optional)')),
                        h('input', {
                          type: 'text', name: 'cwd', className: 'bt-wk-input', value: draft.cwd,
                          placeholder: '~/project', disabled: locked, onChange: patch('cwd'),
                        })),
                      h('label', { className: 'bt-wk-field' },
                        h('span', null, t('Model (optional)')),
                        h('input', {
                          type: 'text', name: 'model', className: 'bt-wk-input', value: draft.model,
                          placeholder: '', disabled: locked, onChange: patch('model'),
                        }))),
                    h('div', { className: 'bt-wk-field' },
                      h('span', null, t('Work item')),
                      h(SelectMenu, {
                        'aria-label': t('Work item'),
                        value: draft.itemId,
                        disabled: locked,
                        options: [
                          { value: '', label: t('Create a new work item') },
                          ...openItems.map(item => ({ value: item.id, label: item.title || t('Untitled work item') })),
                        ],
                        onChange: value => setDraft(d => ({ ...d, itemId: String(value ?? '') })),
                      })),
                    h('div', { className: 'bt-wk-field' },
                      h('span', null, t('Mode')),
                      h(Segmented, { label: t('Mode'), value: draft.mode, className: 'bt-wk-seg' },
                        h('button', {
                          type: 'button', 'aria-pressed': draft.mode === 'read', disabled: locked,
                          onClick: () => setDraft(d => ({ ...d, mode: 'read' })),
                        }, t('Read only')),
                        h('button', {
                          type: 'button', 'aria-pressed': draft.mode === 'write', disabled: locked,
                          onClick: () => setDraft(d => ({ ...d, mode: 'write' })),
                        }, t('Read and write')))),
                    draft.mode === 'write' ? h('label', { className: 'bt-wk-check' },
                      h('input', {
                        type: 'checkbox', name: 'isolate', checked: draft.isolate === true, disabled: locked,
                        onChange: (event) => setDraft(d => ({ ...d, isolate: Boolean(event?.target?.checked) })),
                      }),
                      h('span', null,
                        h('strong', null, t('Use a Git worktree')),
                        h('small', null, t('Run this Worker in its own Git worktree so changes stay isolated.')))) : null,
                    formError ? h('p', { className: 'bt-wk-err', role: 'alert' }, formError) : null,
                    cmdError ? h('p', { className: 'bt-wk-err', role: 'alert' }, hostText(cmdError)) : null,
                    h('div', { className: 'bt-wk-form-foot' },
                      h('button', { type: 'button', className: 'bt-wk-btn', disabled: Boolean(busy), onClick: closeCreate }, t('Cancel')),
                      h('button', { type: 'submit', className: 'bt-wk-btn', 'data-tone': 'primary', disabled: locked }, busy === 'create' ? t('Starting…') : t('Start Worker'))))) : null,
                  !hasAny
                    ? h('div', { className: 'bt-wk-empty' },
                        h('strong', null, t('No work items yet')),
                        h('p', null, t('Create a Worker to do private work for this Bot. Results and follow-ups stay here.')))
                    : h('div', { className: 'bt-wk-groups' },
                        groups.active.length > 0 ? h('section', { className: 'bt-wk-group', 'data-group': 'active' },
                          h('h2', { className: 'bt-wk-group-title' }, t('Active')),
                          h('div', { className: 'bt-wk-list' }, groups.active.map(renderItem))) : null,
                        groups.closed.length > 0 ? h('section', { className: 'bt-wk-group', 'data-group': 'closed' },
                          h('h2', { className: 'bt-wk-group-title' }, t('Closed')),
                          h('div', { className: 'bt-wk-list' }, groups.closed.map(renderItem))) : null))
                : null))))
}

export const WORKER_CSS = `
.bt-wk-pane{z-index:44}
.bt-wk-trigger{position:relative}
.bt-leftcol-foot-rail .bt-wk-trigger[aria-current=page]{background:var(--bt-active);color:var(--bt-ink)}
.bt-wk-page{flex:1;min-width:0;display:flex;flex-direction:column;--bt-flat-w:1;background:var(--bt-main);color:var(--bt-ink);font-family:var(--bt-font);animation:bt-wk-fade .14s ease-out}
.bt-wk-page:focus{outline:none}
@keyframes bt-wk-fade{from{opacity:0}to{opacity:1}}
.bt-wk-top{flex:none;padding:14px 22px;border-bottom:1px solid var(--bt-line)}
.bt-wk-top[data-desktop-only]{border:0}
.bt-wk-desktop{display:flex;flex-direction:column;align-items:center;padding:40px 22px 24px;overflow:auto;text-align:center}
.bt-wk-desktop>span{display:grid;place-items:center;flex:none;width:48px;height:48px;border-radius:13px;background:var(--bt-accent-soft);color:var(--bt-accent)}
.bt-wk-desktop>span svg{width:24px;height:24px}
.bt-wk-desktop h2{margin:18px 0 6px;font-size:16px;line-height:1.5;font-weight:600;text-wrap:balance}
.bt-wk-desktop p{margin:0;max-width:38em;font-size:14px;line-height:1.7;color:color-mix(in srgb,var(--bt-ink) 30%,var(--bt-ink-2));text-wrap:pretty}
.bt-wk-desktop .bt-wk-btn{margin-top:20px;height:34px;padding:0 16px;font-size:13px}
html[data-platform=darwin]:not([data-fullscreen]) .bt-wk-top{padding-left:calc(max(76px,var(--bt-caption-start,76px)) + 12px)}
.bt-wk-head-row,.bt-wk-head-acts{display:flex;align-items:center;gap:6px}
.bt-wk-head-row{justify-content:space-between;flex-wrap:wrap}
.bt-wk-top h1{margin:0;font-size:17px;font-weight:600;letter-spacing:-.02em}
.bt-wk-head-acts{color:var(--bt-ink-2);app-region:no-drag;-webkit-app-region:no-drag}
.bt-wk-scroll{display:grid;grid-template-columns:clamp(208px,22%,276px) minmax(0,1fr);min-height:0;flex:1}
.bt-wk-nav,.bt-wk-stage{overflow:auto;min-width:0;box-sizing:border-box;overscroll-behavior:contain}
.bt-wk-nav{padding:16px 12px;background:color-mix(in srgb,var(--bt-ink) 3%,var(--bt-main));border-right:1px solid var(--bt-line)}
.bt-wk-bots{display:flex;flex-direction:column;gap:4px;border-bottom:1px solid var(--bt-line);padding-bottom:14px}
.bt-wk-pill,.bt-wk-choice{display:flex;align-items:center;width:100%;min-height:40px;gap:10px;border:0;border-radius:8px;padding:7px 10px;text-align:left;background:transparent;color:var(--bt-ink-2);font:inherit;font-size:13px;cursor:pointer}
.bt-wk-pill-name,.bt-wk-choice span{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.bt-wk-pill:hover,.bt-wk-choice:hover,.bt-wk-nav summary:hover{background:var(--bt-hover)}
.bt-wk-pill[aria-pressed=true]{color:var(--bt-ink);font-weight:600}
.bt-wk-pill[aria-pressed=true]::after{content:'';width:7px;height:7px;background:var(--bt-green);border-radius:50%;margin-left:auto;flex:none}
.bt-wk-nav details{margin-top:16px}
.bt-wk-nav summary,.bt-wk-config summary{font-size:12px;line-height:20px;color:var(--bt-ink-2);padding:7px 10px;cursor:pointer;border-radius:7px;overflow-wrap:anywhere}
.bt-wk-choice:before{content:'';width:10px;height:10px;border-radius:50%;border:1.5px solid currentColor;flex:none}
.bt-wk-choice[data-closed]:before{background:var(--bt-green);border-color:var(--bt-green)}
.bt-wk-choice small{margin-left:auto;font-size:12px;font-variant-numeric:tabular-nums}
.bt-wk-choice[aria-current=page]{background:color-mix(in srgb,var(--bt-accent) 11%,transparent);color:var(--bt-ink);font-weight:600}
.bt-wk-choice[aria-current=page]:before{border-color:var(--bt-accent);background:var(--bt-accent)}
.bt-wk-settings{border-top:1px solid var(--bt-line);padding-top:12px}
.bt-wk-settings summary{display:flex;gap:8px;align-items:center}
.bt-wk-limit{margin:8px 10px}
.bt-wk-stage{padding:clamp(22px,4vw,60px) clamp(22px,5vw,80px) 60px;overflow-anchor:none}
.bt-wk-stage>*{max-width:860px;margin-inline:auto}
.bt-wk-stage>*+*{margin-top:14px}
.bt-wk-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;flex:none;height:30px;padding:0 11px;border:1px solid var(--bt-line-2);border-radius:8px;background:var(--bt-card);color:var(--bt-ink);font:inherit;font-size:12px;line-height:16px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .12s ease,border-color .12s ease,color .12s ease}
.bt-wk-btn:hover:not(:disabled){background:var(--bt-hover)}
.bt-wk-btn:disabled{opacity:.45;cursor:default}
.bt-wk-btn[data-tone=primary]{background:var(--bt-accent);border-color:transparent;color:var(--bt-accent-ink)}
.bt-wk-btn[data-tone=primary]:hover:not(:disabled){background:var(--bt-accent);filter:brightness(1.04)}
.bt-wk-btn[data-tone=danger]{color:var(--bt-danger);border-color:color-mix(in srgb,var(--bt-danger) 38%,var(--bt-line-2))}
.bt-wk-btn-sm{height:26px;padding:0 9px;font-size:12px}
.bt-wk-head-acts .bt-wk-btn svg{width:14px;height:14px}
.bt-wk-limit{display:inline-flex;align-items:center;gap:6px;min-width:0}
.bt-wk-limit-label{font-size:12px;line-height:16px;color:var(--bt-ink-2);white-space:nowrap}
.bt-wk-num{width:52px;height:28px;box-sizing:border-box;border:1px solid var(--bt-line-2);border-radius:7px;background:var(--bt-main);color:var(--bt-ink);font:inherit;font-size:12px;font-variant-numeric:tabular-nums;padding:0 6px;outline:none}
.bt-wk-banner{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:8px 10px;border-radius:10px;border:1px solid var(--bt-line);background:var(--bt-card);color:var(--bt-ink-2);font-size:12px;line-height:17px}
.bt-wk-banner[data-tone=danger]{border-color:color-mix(in srgb,var(--bt-danger) 40%,var(--bt-line));background:color-mix(in srgb,var(--bt-danger) 8%,var(--bt-card));color:var(--bt-ink)}
.bt-wk-banner-text{flex:1;min-width:140px;overflow-wrap:anywhere}
.bt-wk-state{margin:12px 0;font-size:13px;line-height:20px;color:var(--bt-ink-2)}
.bt-wk-state-error{display:flex;flex-direction:column;align-items:flex-start;gap:8px;padding:14px;border:1px solid var(--bt-line);border-radius:12px;background:var(--bt-card);color:var(--bt-ink)}
.bt-wk-state-error p{margin:0;font-size:12px;line-height:18px;color:var(--bt-ink-2);overflow-wrap:anywhere}
.bt-wk-empty{display:flex;flex-direction:column;gap:4px;padding:20px 16px;border:1px dashed var(--bt-line-2);border-radius:12px;text-align:center;color:var(--bt-ink-2)}
.bt-wk-empty strong{font-size:13px;font-weight:600;color:var(--bt-ink)}
.bt-wk-empty p{margin:0;font-size:12px;line-height:18px}
.bt-wk-form,.bt-wk-memory{display:flex;flex-direction:column;gap:14px;padding:22px;min-width:0;overflow:auto;font:14px/1.5 var(--bt-font)}
.bt-wk-form-head{display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:13px;line-height:18px}
.bt-wk-field{display:flex;flex-direction:column;gap:5px;min-width:0}
.bt-wk-field>span{font-size:12px;line-height:16px;font-weight:500;color:var(--bt-ink-2)}
.bt-wk-input,.bt-wk-area{width:100%;box-sizing:border-box;border:1px solid var(--bt-line-2);border-radius:8px;background:var(--bt-main);color:var(--bt-ink);font:inherit;font-size:13px;line-height:19px;padding:7px 9px;outline:none}
.bt-wk-input::placeholder,.bt-wk-area::placeholder{color:var(--bt-ink-3);opacity:.85}
.bt-wk-input:focus-visible,.bt-wk-area:focus-visible,.bt-wk-btn:focus-visible,.bt-wk-pill:focus-visible,.bt-wk-worker-toggle:focus-visible,.bt-wk-num:focus-visible,.bt-wk-check input:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-wk-input:disabled,.bt-wk-area:disabled,.bt-wk-num:disabled{opacity:.55;cursor:default}
.bt-wk-area{resize:vertical;min-height:64px;font-family:inherit}
.bt-wk-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.bt-wk-seg{align-self:flex-start;max-width:100%}
.bt-wk-seg button{height:28px;font-size:12px;white-space:nowrap}
.bt-wk-check{display:flex;align-items:flex-start;gap:8px;min-width:0;cursor:pointer}
.bt-wk-check input{margin:2px 0 0;flex:none;accent-color:var(--bt-accent)}
.bt-wk-check span{display:flex;flex-direction:column;gap:2px;min-width:0}
.bt-wk-check strong{font-size:12px;line-height:17px;font-weight:500;color:var(--bt-ink)}
.bt-wk-check small{font-size:12px;line-height:17px;color:var(--bt-ink-3);overflow-wrap:anywhere}
.bt-wk-err{margin:0;font-size:12px;line-height:17px;color:var(--bt-danger);overflow-wrap:anywhere}
.bt-wk-form-foot{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap}
.bt-wk-group-title,.bt-wk-item[hidden]{display:none}
.bt-wk-item-head{padding-bottom:22px;border-bottom:1px solid var(--bt-line)}
.bt-wk-item-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap}
.bt-wk-item-title-wrap{display:flex;flex-direction:column;gap:9px;min-width:0;flex:1 1 180px}
.bt-wk-item-title{margin:0;font-size:25px;line-height:1.35;font-weight:600;letter-spacing:-.025em;overflow-wrap:anywhere}
.bt-wk-meta,.bt-wk-count{font-size:12px;color:var(--bt-ink-2);font-variant-numeric:tabular-nums}
.bt-wk-item-acts{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.bt-wk-item-acts .bt-wk-btn,.bt-wk-memory-open.bt-wk-btn{border:0;background:transparent;color:var(--bt-ink-2);height:32px}
.bt-wk-item-acts .bt-wk-btn:first-child,.bt-wk-memory-open.bt-wk-btn{color:var(--bt-accent)}
.bt-wk-worker{border-bottom:1px solid var(--bt-line);min-width:0}
.bt-wk-worker-head{display:flex;align-items:center;gap:6px;padding:10px 0;min-width:0}
.bt-wk-worker-toggle{display:flex;align-items:center;gap:10px;min-width:0;flex:1;min-height:38px;padding:0 6px;border:0;border-radius:7px;background:transparent;color:var(--bt-ink);font:inherit;font-size:14px;line-height:20px;font-weight:550;text-align:left;cursor:pointer}
.bt-wk-worker-toggle svg{flex:none;color:var(--bt-ink-2)}
.bt-wk-worker-toggle[aria-expanded=true] svg{transform:rotate(90deg)}
.bt-wk-worker-title{margin-right:auto}
@media(hover:hover) and (pointer:fine){.bt-wk-worker-head:not(:hover):not(:focus-within) .bt-wk-worker-acts{opacity:0;pointer-events:none}}
.bt-wk-worker-toggle:hover:not(:disabled){background:var(--bt-hover)}
.bt-wk-worker-toggle:disabled{cursor:default;opacity:.7}
.bt-wk-worker-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-wk-status{display:inline-flex;align-items:center;gap:6px;flex:none;color:var(--bt-ink-2);font-size:12px;font-weight:500}
.bt-wk-status:before{content:'';width:7px;height:7px;border-radius:50%;background:currentColor}
.bt-wk-status:is([data-status=running],[data-status=active],[data-status=queued]){color:var(--bt-accent)}
.bt-wk-status:is([data-status=paused],[data-status=pausing]){color:var(--bt-warn)}
.bt-wk-status:is([data-status=done],[data-status=completed],[data-status=succeeded],[data-status=success]){color:var(--bt-green)}
.bt-wk-status:is([data-status=failed],[data-status=error],[data-status=stopped],[data-status=stopping],[data-status=cancelled],[data-status=canceled]){color:var(--bt-danger)}
.bt-wk-worker-acts{display:flex;align-items:center;gap:1px;flex:none}
.bt-wk-act{width:26px;height:26px;border-radius:7px;color:var(--bt-ink-2)}
.bt-wk-act:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-wk-act:disabled{opacity:.4;cursor:default}
.bt-wk-act-danger:hover:not(:disabled){color:var(--bt-danger)}
.bt-wk-act svg{width:14px;height:14px}
.bt-wk-confirm{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin:0 8px 8px;padding:8px 10px;border-radius:8px;border:1px solid color-mix(in srgb,var(--bt-danger) 35%,var(--bt-line));background:color-mix(in srgb,var(--bt-danger) 7%,var(--bt-main));font-size:12px;line-height:17px}
.bt-wk-confirm-acts{display:flex;align-items:center;gap:6px;flex:none}
.bt-wk-details{display:flex;flex-direction:column;gap:18px;padding:0 10px 24px 30px;min-width:0}
.bt-wk-config summary{padding:0}
.bt-wk-dl{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px 14px;margin:8px 0 0}
.bt-wk-dl-row{display:flex;flex-direction:column;gap:1px;min-width:0}
.bt-wk-dl dt{font-size:11px;line-height:15px;font-weight:500;color:var(--bt-ink-3)}
.bt-wk-dl dd{margin:0;font-size:12px;line-height:17px;color:var(--bt-ink);overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.bt-wk-empty-line{margin:16px 0;font-size:13px;color:var(--bt-ink-2)}
.bt-wk-run{margin-left:5px;padding:0 0 24px 22px;position:relative;border-left:1px solid var(--bt-line-2);overflow-wrap:anywhere}
.bt-wk-run:last-child{padding-bottom:0}
.bt-wk-run:before{content:'';position:absolute;left:-5px;top:5px;width:9px;height:9px;border-radius:50%;background:var(--bt-accent);box-shadow:0 0 0 4px var(--bt-main)}
.bt-wk-run-head{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.bt-wk-run-row{margin-top:12px}
.bt-wk-run-label{font-size:12px;line-height:18px;font-weight:500;color:var(--bt-ink-2)}
.bt-wk-run-text{margin-top:3px;font-size:14px;line-height:1.75;color:var(--bt-ink);white-space:pre-wrap;overflow-wrap:anywhere;max-height:45vh;overflow-y:auto}
.bt-wk-run-text[data-empty]{color:var(--bt-ink-3);font-style:italic}
.bt-wk-memory-note{margin:0;font-size:13px;color:var(--bt-ink-2)}
.bt-wk-memory-input{min-height:110px}
.bt-wk-memory-count{font-size:11px;line-height:15px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;text-align:right}
.bt-wk-memory-acts{display:flex;align-items:center;justify-content:flex-end;gap:6px;flex-wrap:wrap}
.bt-wk-memory-saved{margin:0;font-size:11px;line-height:16px;color:var(--bt-green)}
.bt-wk-memory-open{margin:6px 0 0 -9px}
.bt-wk-follow{display:flex;align-items:flex-end;gap:8px;min-width:0;border:1px solid var(--bt-line-2);padding:8px;border-radius:14px}
.bt-wk-follow:focus-within{border-color:var(--bt-accent)}
.bt-wk-follow-input,.bt-wk-follow-input:focus-visible{flex:1;min-width:0;min-height:36px;border:none;outline:none;padding:5px 6px}
.bt-wk-follow .bt-wk-btn{height:32px;background:var(--bt-accent);color:var(--bt-accent-ink);border:none}
.bt-wk-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}
@media (max-width:720px){
  .bt-wk-top{padding:12px 14px}
  .bt-wk-scroll{display:flex;flex-direction:column}
  .bt-wk-nav{flex:none;max-height:32vh;border-right:none;border-bottom:1px solid var(--bt-line);padding:6px 12px}
  .bt-wk-bots{flex-direction:row;overflow:auto;padding-bottom:4px}
  .bt-wk-pill,.bt-wk-choice{width:auto;max-width:100%;flex:none;display:inline-flex;vertical-align:middle}
  .bt-wk-nav details{margin-top:2px}
  .bt-wk-nav summary{padding:4px 8px}
  .bt-wk-settings{padding-top:4px}
  .bt-wk-stage{flex:1;padding:20px 16px 48px}
  .bt-wk-grid,.bt-wk-dl{grid-template-columns:1fr}
  .bt-wk-item-title{font-size:21px}
  .bt-wk-item-head{padding-bottom:10px}
  .bt-wk-details{padding:0 0 18px 6px}
  .bt-wk-worker-toggle{gap:5px;padding:0}
  .bt-wk-worker-head{flex-wrap:wrap}
  .bt-wk-worker-acts .bt-wk-act{width:32px;height:36px}
}
`

export default WorkerPane
