// Standalone `show_view` tool and pending-card / revision-snapshot store for Deep View.
import { randomUUID } from 'node:crypto'
import { isRecord } from './contracts.js'
import { validateViewAnswer } from './core.js'
import { resolveViewInput, viewReply } from './reply.js'
import { showViewDescription, showViewJsonSchema } from './tool-schema.js'

const DEFAULT_MAX_SNAPSHOTS = 256

const invalidArgsError = (message) => Object.assign(new Error(`invalid arguments: ${message}`), { code: 'INVALID_ARGS' })

export function validateShowViewArgs(args) {
  if (!isRecord(args)) throw invalidArgsError('parameters must be an object')
  if (args.view === undefined) throw invalidArgsError('parameters.view is required')
  if (typeof args.view !== 'string' && !isRecord(args.view)) {
    throw invalidArgsError('parameters.view must be an object or string')
  }
  if (args.title !== undefined && typeof args.title !== 'string') {
    throw invalidArgsError('parameters.title must be a string')
  }
  if (args.await_reply !== undefined && typeof args.await_reply !== 'boolean') {
    throw invalidArgsError('parameters.await_reply must be a boolean')
  }
  if (args.view_id !== undefined && typeof args.view_id !== 'string') {
    throw invalidArgsError('parameters.view_id must be a string')
  }
  if (args.base_revision !== undefined && (typeof args.base_revision !== 'number' || !Number.isInteger(args.base_revision))) {
    throw invalidArgsError('parameters.base_revision must be an integer')
  }
}

export function createDeepViewStore(options = {}) {
  const maxSnapshots = Number.isInteger(options.maxSnapshots) && options.maxSnapshots > 0
    ? options.maxSnapshots
    : DEFAULT_MAX_SNAPSHOTS
  const snapshots = new Map()
  const pendingViews = new Map()

  const rememberSnapshot = (sessionId, viewId, snapshot) => {
    const key = `${sessionId}\0${viewId}`
    snapshots.delete(key)
    snapshots.set(key, snapshot)
    while (snapshots.size > maxSnapshots) {
      const oldest = snapshots.keys().next().value
      if (oldest === undefined) break
      snapshots.delete(oldest)
    }
  }

  const getSnapshot = (sessionId, viewId) => snapshots.get(`${sessionId}\0${viewId}`)

  const listSnapshots = (sessionId) => {
    const prefix = `${sessionId}\0`
    const list = []
    for (const [key, value] of snapshots) {
      if (key.startsWith(prefix)) list.push(value)
    }
    return list
  }

  const getPending = sessionId => pendingViews.get(sessionId)

  const dismiss = (sessionId, viewId) => {
    const pending = pendingViews.get(sessionId)
    if (pending === undefined) return false
    if (viewId !== undefined && pending.id !== viewId) return false
    pendingViews.delete(sessionId)
    options.onDismiss?.(pending)
    return true
  }

  const clearSession = (sessionId) => {
    const prefix = `${sessionId}\0`
    for (const key of snapshots.keys()) {
      if (key.startsWith(prefix)) snapshots.delete(key)
    }
    return dismiss(sessionId)
  }

  const clearAll = () => {
    snapshots.clear()
    for (const pending of pendingViews.values()) {
      pendingViews.delete(pending.sessionId)
      options.onDismiss?.(pending)
    }
  }

  const submitAnswer = (sessionId, viewId, action, values) => {
    const pending = pendingViews.get(sessionId)
    if (pending === undefined || pending.id !== viewId) {
      return { ok: false, code: 'stale', error: 'This view is no longer open' }
    }
    const checked = validateViewAnswer(pending.view, action, values)
    if (checked.error !== undefined) {
      return { ok: false, code: 'invalid', error: checked.error }
    }
    const reply = viewReply(pending, action, values)
    if (reply === undefined) {
      return { ok: false, code: 'invalid', error: 'Nothing to send' }
    }
    pendingViews.delete(sessionId)
    options.onAnswer?.({ sessionId, card: pending, action, values: checked, reply })
    return { ok: true, card: pending, values: checked, reply }
  }

  const show = async (args, exec = {}) => {
    validateShowViewArgs(args)
    const sessionId = exec?.agent?.id ?? exec?.sessionId ?? 'default'
    const viewId = typeof args.view_id === 'string' && args.view_id.trim() !== '' ? args.view_id.trim() : undefined
    const baseRevision = args.base_revision
    if (baseRevision !== undefined && viewId === undefined) {
      return 'base_revision requires view_id.'
    }
    const existing = viewId === undefined ? undefined : getSnapshot(sessionId, viewId)
    if (baseRevision !== undefined) {
      if (existing === undefined) return `Unknown view_id "${viewId}" for base_revision ${baseRevision}.`
      if (baseRevision !== existing.revision) return `View "${viewId}" is at revision ${existing.revision}, not ${baseRevision}.`
    }
    const resolved = resolveViewInput(args.title, args.view, baseRevision !== undefined ? existing : undefined)
    if (resolved.error !== undefined) return resolved.error
    const checked = resolved.shown
    const { title, view } = checked
    if (!checked.interactive && args.await_reply === true) {
      return 'This view has nothing to submit; call show_view with await_reply: false.'
    }
    if (checked.interactive && args.await_reply === false) {
      return 'This view has controls to submit, so it waits for the user\'s answer; call show_view without await_reply: false.'
    }
    const revision = viewId === undefined ? undefined : (existing?.revision ?? 0) + 1
    if (viewId !== undefined) {
      rememberSnapshot(sessionId, viewId, {
        id: viewId,
        title,
        view,
        interactive: checked.interactive,
        revision,
        ...(resolved.source !== undefined ? { source: resolved.source } : {}),
      })
    }
    const revisionNote = viewId !== undefined ? ` (view_id: ${viewId}, revision: ${revision})` : ''
    const awaitReply = args.await_reply ?? checked.interactive
    if (!awaitReply) {
      await options.onShow?.({
        sessionId,
        viewId,
        revision,
        title,
        view,
        interactive: false,
        awaitReply: false,
        callId: exec?.callId ?? null,
      })
      return `The view is on screen.${revisionNote}`
    }
    const prev = pendingViews.get(sessionId)
    if (prev !== undefined && prev.callId !== exec?.callId) {
      dismiss(sessionId, prev.id)
    }
    const card = {
      id: randomUUID(),
      sessionId,
      ...(exec?.callId ? { callId: exec.callId } : {}),
      ...(viewId !== undefined ? { viewId, revision } : {}),
      title,
      view,
      askedAt: Date.now(),
    }
    pendingViews.set(sessionId, card)
    await options.onShow?.({
      sessionId,
      card,
      viewId,
      revision,
      title,
      view,
      interactive: true,
      awaitReply: true,
      callId: exec?.callId ?? null,
    })
    if (typeof exec?.yieldTurn === 'function') exec.yieldTurn('waiting_user_view')
    else exec?.concludeTurn?.()
    return 'The view is on screen; the user\'s answer arrives as their next message.'
  }

  return {
    getSnapshot,
    listSnapshots,
    getPending,
    dismiss,
    clearSession,
    clearAll,
    submitAnswer,
    show,
  }
}

export function createShowViewTool(options = {}) {
  const store = options.store ?? createDeepViewStore(options)
  const description = options.description ?? showViewDescription({ where: options.where ?? 'the chat' })
  return {
    name: 'show_view',
    host: 'independent',
    description,
    parameters: showViewJsonSchema,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    presentCall: (args) => {
      if (!isRecord(args) || args.view === undefined) return undefined
      const title = typeof args.title === 'string' && args.title.trim() !== '' ? args.title.trim() : 'Show view'
      return { card: 'generic', title, kind: 'other' }
    },
    execute: (args, exec) => store.show(args, exec),
  }
}
