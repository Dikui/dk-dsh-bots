// Run coordinator for pure Remote MCP (v2.3 §4.3):
// - Deterministic rootWorkId = 'w_ext_' + runId (zero active[0] fallback)
// - Subscribe BEFORE initial getExternalRunSnapshots reconciliation + stateVersion merge
// - Separate subActor from root sessionId/sessionEpoch
// - Separate quotas: ONLY new send_message consumes daily/concurrent quota
// - answer_input persists status='pending' receipt before host answerExternalQuestion
// - B3 post-short-wait re-verification of user/token/grant/externalAccess/!isMain
// - Lease generation guard before every async write
import { createHash, randomBytes } from 'node:crypto'
import { ACTIVE_RUN_STATUSES, TERMINAL_RUN_STATUSES } from './store.js'

export const DEFAULT_WAIT_MS = 12_000
export const MAX_WAIT_MS = 25_000
const ACTIVE_STATUSES = new Set(ACTIVE_RUN_STATUSES)
const TERMINAL_STATUSES = new Set(TERMINAL_RUN_STATUSES)
const EARLY_RETURN_STATUSES = new Set([
  ...TERMINAL_STATUSES,
  'needs_input',
  'waiting_approval',
  'paused_verification',
])
const DAY_MS = 24 * 60 * 60 * 1000
const IDEM_TTL_MS = 24 * 60 * 60 * 1000
const MAX_THREAD_KEY_LEN = 128

const newRunId = () => `run_${randomBytes(8).toString('hex')}`
const newThreadId = () => `thr_${randomBytes(8).toString('hex')}`
const makeRootWorkId = runId => `w_ext_${runId}`

function sha256Json(obj) {
  return createHash('sha256').update(JSON.stringify(obj), 'utf8').digest('hex')
}

export function normalizeThreadKey(raw) {
  if (raw === undefined || raw === null || raw === '') return 'default'
  if (typeof raw !== 'string') {
    throw gatewayError(400, 'edge/invalid-thread-key', 'thread_key must be a string.')
  }
  const trimmed = raw.trim()
  if (trimmed === '') return 'default'
  if (trimmed.length > MAX_THREAD_KEY_LEN || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw gatewayError(400, 'edge/invalid-thread-key', 'thread_key is invalid or too long.')
  }
  return trimmed
}

export function normalizeIdempotencyKey(raw) {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string') {
    throw gatewayError(400, 'edge/invalid-idempotency-key', 'idempotency_key must be a string.')
  }
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (trimmed.length > 200 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw gatewayError(400, 'edge/invalid-idempotency-key', 'idempotency_key is invalid or too long.')
  }
  return trimmed
}

export function sendPayloadHash({ botId, threadKey, text, shareAction, attachmentIds = [], inlineAttachments = [] }) {
  const action = shareAction === undefined ? {} : { shareAction }
  const hasAtts = (Array.isArray(attachmentIds) && attachmentIds.length > 0)
    || (Array.isArray(inlineAttachments) && inlineAttachments.length > 0)
  if (!hasAtts) {
    return sha256Json({ scope: 'send_message', botId, threadKey, text, ...action })
  }
  return sha256Json({
    scope: 'send_message',
    botId,
    threadKey,
    text,
    ...action,
    attachmentIds: Array.isArray(attachmentIds) ? attachmentIds : [],
    inlineDigest: Array.isArray(inlineAttachments) && inlineAttachments.length > 0
      ? sha256Json(inlineAttachments.map(item => ({
          name: item?.name ?? '',
          mime: item?.mime ?? '',
          content_text: item?.content_text ?? null,
          content_base64: item?.content_base64 ?? null,
        })))
      : null,
  })
}

export function answerPayloadHash({ runId, waitId, version, answer }) {
  return sha256Json({ scope: 'answer_input', runId, waitId, version, answer })
}

function makeAnswerOpId(userId, idempotencyKey) {
  if (idempotencyKey) {
    const digest = createHash('sha256').update(`${userId}:answer_input:${idempotencyKey}`, 'utf8').digest('hex').slice(0, 24)
    return `op_ans_${digest}`
  }
  return `op_ans_${randomBytes(12).toString('hex')}`
}

function gatewayError(status, code, message, extra = {}) {
  return Object.assign(new Error(message), { status, code, ...extra })
}

function leaseLostError(message = 'Gateway write lease is no longer active.') {
  return gatewayError(503, 'ELOCKLOST', message)
}

function normalizeHostStatus(raw) {
  if (raw === 'done') return 'completed'
  if (typeof raw === 'string' && (ACTIVE_STATUSES.has(raw) || TERMINAL_STATUSES.has(raw))) return raw
  return null
}

function formatRunBody(run, { replayed = false } = {}) {
  const out = {
    status: run.status,
    run_id: run.runId,
    thread_id: run.threadId,
    root_work_id: run.rootWorkId,
    bot_id: run.botId,
    bot_name: run.botName,
    state_version: run.stateVersion ?? 0,
    ...(replayed ? { replayed: true } : {}),
  }
  if (run.status === 'completed') {
    out.reply = run.replyText ?? ''
    if (run.cursor) out.cursor = run.cursor
  } else if (run.status === 'failed') {
    out.error = run.error?.message ?? 'Turn failed'
    if (run.error?.code) out.error_code = run.error.code
  } else if (run.status === 'stopped') {
    if (run.replyText) out.reply = run.replyText
  } else if (run.status === 'needs_input' && run.needsInput) {
    out.needs_input = run.needsInput
  } else if (run.status === 'waiting_approval' && run.approvalSummary) {
    out.approval_summary = run.approvalSummary
  } else if (run.status === 'paused_verification' && run.approvalSummary) {
    out.approval_summary = run.approvalSummary
  }
  return out
}

export function createRunCoordinator({
  store,
  auth,
  backend,
  attachments = null,
  lease,
  isActive = () => true,
  now = Date.now,
  warn = () => {},
}) {
  const waiters = new Map() // runId -> { resolve, timer }
  const inFlightDispatch = new Set() // runIds currently inside backend.sendExternalMessage
  const gapRunIds = new Set() // runIds flagged for snapshot catch-up due to version gap
  const eventBuffer = []
  let reconcilingInitial = true
  let disposed = false

  const assertLease = (context) => {
    if (disposed || !isActive() || store.isClosed?.()) {
      throw leaseLostError()
    }
    if (typeof backend.assertWriteLease === 'function') {
      try {
        backend.assertWriteLease(lease, context)
      } catch (err) {
        const code = err?.code === 'bot/read-only' ? 'bot/read-only' : 'ELOCKLOST'
        throw gatewayError(503, code, err?.message ?? 'Gateway write lease lost.')
      }
    }
  }

  const resolveWaiter = (run, aborted = false) => {
    const waiter = waiters.get(run.runId)
    if (!waiter) return false
    waiters.delete(run.runId)
    clearTimeout(waiter.timer)
    waiter.resolve(aborted ? { aborted: true } : { run })
    return true
  }

  const settlePendingSendReceipt = (run) => {
    if (!TERMINAL_STATUSES.has(run.status)) return
    store.settleIdempotencyByResource({
      userId: run.userId,
      scope: 'send_message',
      resourceId: run.runId,
      responseStatus: run.status === 'failed' ? 502 : 200,
      response: formatRunBody(run),
    })
  }

  const applyHostUpdate = (payload) => {
    if (disposed || !isActive() || store.isClosed?.()) return null
    if (!payload || typeof payload !== 'object') return null
    const runId = typeof payload.runId === 'string' ? payload.runId : null
    if (!runId) return null

    // Strictly match by runId (and verify rootWorkId when supplied); zero active[0] fallback.
    const existing = store.getRun(runId)
    if (!existing || existing.legacyReadonly) return null
    if (payload.rootWorkId && existing.rootWorkId && payload.rootWorkId !== existing.rootWorkId) {
      return null
    }

    // Handle host confirming an undispatched queued run is missing and invalidated.
    if (payload.missing === true && payload.invalidated === true) {
      if (existing.status !== 'queued' || inFlightDispatch.has(runId)) return existing
      try { assertLease('reconcile-missing') } catch { return null }
      const updated = store.updateRun(runId, {
        status: 'failed',
        needsInput: null,
        approvalSummary: null,
        error: { code: 'edge/undispatched-lost', message: 'Run was not admitted by host and request expired.' },
      })
      if (updated) {
        gapRunIds.delete(runId)
        settlePendingSendReceipt(updated)
        resolveWaiter(updated)
      }
      return updated
    }

    const incomingVersion = Number.isInteger(payload.stateVersion) ? payload.stateVersion : null
    const currentVersion = Number.isInteger(existing.stateVersion) ? existing.stateVersion : 0
    if (incomingVersion !== null) {
      if (incomingVersion < currentVersion) return existing
      if (incomingVersion > currentVersion + 1) {
        gapRunIds.add(runId)
        void catchUpRun(runId)
      }
    }

    const nextStatus = normalizeHostStatus(payload.status) ?? existing.status

    // Terminal immutability: once completed/failed/stopped, reject non-terminal reversions
    // and reject missing or non-increasing stateVersion updates.
    if (TERMINAL_STATUSES.has(existing.status)) {
      if (!TERMINAL_STATUSES.has(nextStatus) || incomingVersion === null || incomingVersion <= currentVersion) {
        return existing
      }
    }

    // Keep subActor strictly separate from root sessionId/sessionEpoch.
    const hasSubActor = Boolean(payload.subActor && typeof payload.subActor === 'object')
    const rootSessionId = typeof payload.rootSessionId === 'string' && payload.rootSessionId !== ''
      ? payload.rootSessionId
      : (!hasSubActor && typeof payload.sessionId === 'string' && payload.sessionId !== '' ? payload.sessionId : undefined)
    const rootSessionEpoch = Number.isInteger(payload.rootSessionEpoch)
      ? payload.rootSessionEpoch
      : (!hasSubActor && Number.isInteger(payload.sessionEpoch) ? payload.sessionEpoch : undefined)

    const patch = {
      status: nextStatus,
      ...(incomingVersion !== null ? { stateVersion: incomingVersion } : {}),
      ...(rootSessionId !== undefined ? { sessionId: rootSessionId } : {}),
      ...(rootSessionEpoch !== undefined ? { sessionEpoch: rootSessionEpoch } : {}),
      ...(Number.isInteger(payload.turn) ? { turn: payload.turn } : {}),
    }

    if (typeof payload.reply === 'string') patch.replyText = payload.reply
    else if (typeof payload.replyText === 'string') patch.replyText = payload.replyText
    if (typeof payload.cursor === 'string') patch.cursor = payload.cursor
    if (payload.error !== undefined) patch.error = payload.error

    if (TERMINAL_STATUSES.has(nextStatus)) {
      patch.needsInput = null
      patch.approvalSummary = null
      if (nextStatus !== 'failed' && payload.error === undefined) patch.error = null
    } else if (nextStatus === 'needs_input') {
      if (payload.needsInput !== undefined) patch.needsInput = payload.needsInput
      patch.approvalSummary = null
    } else if (nextStatus === 'waiting_approval' || nextStatus === 'paused_verification') {
      if (payload.approvalSummary !== undefined) patch.approvalSummary = payload.approvalSummary
      if (payload.needsInput === undefined) patch.needsInput = null
      else patch.needsInput = payload.needsInput
    } else {
      if (payload.needsInput !== undefined) patch.needsInput = payload.needsInput
      else patch.needsInput = null
      if (payload.approvalSummary !== undefined) patch.approvalSummary = payload.approvalSummary
      else patch.approvalSummary = null
    }

    try { assertLease('apply-host-update') } catch { return null }

    const res = store.updateRun(runId, patch, { onlyIfNewerVersion: true })
    if (!res || res.stale) return res?.run ?? existing
    const updated = res.run

    if (incomingVersion !== null) gapRunIds.delete(runId)

    if ((rootSessionId !== undefined || rootSessionEpoch !== undefined) && updated.threadId) {
      store.updateThread(updated.threadId, {
        ...(rootSessionId !== undefined ? { sessionId: rootSessionId } : {}),
        ...(rootSessionEpoch !== undefined ? { sessionEpoch: rootSessionEpoch } : {}),
      })
    }

    if (TERMINAL_STATUSES.has(updated.status)) {
      settlePendingSendReceipt(updated)
    }
    if (EARLY_RETURN_STATUSES.has(updated.status)) {
      resolveWaiter(updated)
    }
    return updated
  }

  const normalizeSnapshotBatch = (raw, requestedRunIds) => {
    const snapshots = []
    const missingSet = new Set()
    const invalidatedSet = new Set()
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item && typeof item === 'object' && typeof item.runId === 'string') {
          snapshots.push(item)
          if (item.missing === true) missingSet.add(item.runId)
          if (item.invalidated === true) invalidatedSet.add(item.runId)
        }
      }
    } else if (raw && typeof raw === 'object') {
      const list = Array.isArray(raw.snapshots) ? raw.snapshots : []
      for (const item of list) {
        if (item && typeof item === 'object' && typeof item.runId === 'string') {
          snapshots.push(item)
        }
      }
      if (Array.isArray(raw.missingRunIds)) for (const id of raw.missingRunIds) missingSet.add(id)
      if (Array.isArray(raw.invalidatedRunIds)) for (const id of raw.invalidatedRunIds) invalidatedSet.add(id)
    }
    return { snapshots, missingSet, invalidatedSet, requestedRunIds }
  }

  const catchUpRun = async (runId) => {
    if (disposed || !isActive() || typeof backend.getExternalRunSnapshots !== 'function') return null
    try {
      const raw = await backend.getExternalRunSnapshots([runId])
      if (disposed || !isActive()) return null
      const { snapshots, missingSet, invalidatedSet } = normalizeSnapshotBatch(raw, [runId])
      for (const snap of snapshots) {
        if (snap.runId !== runId) continue
        applyHostUpdate(snap)
      }
      if (missingSet.has(runId) && invalidatedSet.has(runId)) {
        applyHostUpdate({ runId, missing: true, invalidated: true })
      }
    } catch (err) {
      warn('edge-gateway: snapshot catch-up failed for %s: %s', runId, err?.message ?? err)
    }
    return store.isClosed?.() ? null : store.getRun(runId)
  }

  // Subscribe BEFORE taking initial snapshot so no transition is missed.
  const offBackend = backend.subscribe?.((event) => {
    if (disposed || !isActive()) return
    if (!event || typeof event !== 'object' || typeof event.runId !== 'string') return
    if (reconcilingInitial) {
      eventBuffer.push(event)
      return
    }
    applyHostUpdate(event)
  })

  const reconcileInitial = async () => {
    if (disposed || !isActive()) return
    try {
      if (typeof backend.getExternalRunSnapshots === 'function') {
        const active = store.listNonTerminalRuns()
        if (active.length > 0) {
          const runIds = active.map(r => r.runId)
          const raw = await backend.getExternalRunSnapshots(runIds)
          if (disposed || !isActive()) return
          const { snapshots, missingSet, invalidatedSet } = normalizeSnapshotBatch(raw, runIds)
          for (const snap of snapshots) {
            applyHostUpdate(snap)
          }
          for (const runId of missingSet) {
            if (invalidatedSet.has(runId)) {
              applyHostUpdate({ runId, missing: true, invalidated: true })
            }
          }
        }
      }
    } catch (err) {
      warn('edge-gateway: initial snapshot reconciliation failed: %s', err?.message ?? err)
    } finally {
      reconcilingInitial = false
      const buffered = eventBuffer.splice(0)
      for (const ev of buffered) {
        applyHostUpdate(ev)
      }
    }
  }

  const ready = reconcileInitial()

  const reverifyOrThrow = async ({ userId, tokenId, botId }) => {
    assertLease('reverify-access')
    const check = await auth.recheckAccess({ userId, tokenId, botId, backend })
    if (!check.ok) {
      throw gatewayError(check.status, check.code, check.message)
    }
    assertLease('reverify-post')
    return check
  }

  const ensureThread = async ({ user, bot, threadKey }) => {
    let thread = store.getActiveThread(user.id, bot.id, threadKey)
    if (thread) return thread
    assertLease('ensure-thread')
    const candidateId = newThreadId()
    const ensured = typeof backend.ensureExternalThread === 'function'
      ? await backend.ensureExternalThread({ threadId: candidateId, botId: bot.id, callerId: user.id, threadKey })
      : { threadId: candidateId, sessionId: null, sessionEpoch: 0 }
    assertLease('persist-thread')
    const finalThreadId = typeof ensured?.threadId === 'string' && ensured.threadId !== '' ? ensured.threadId : candidateId
    const existing = store.getActiveThread(user.id, bot.id, threadKey)
    if (existing) {
      if (ensured?.sessionId || Number.isInteger(ensured?.sessionEpoch)) {
        return store.updateThread(existing.threadId, {
          sessionId: ensured.sessionId ?? null,
          sessionEpoch: Number.isInteger(ensured.sessionEpoch) ? ensured.sessionEpoch : null,
        })
      }
      return existing
    }
    const byId = store.getThread(finalThreadId)
    if (byId && byId.archivedAt === null && byId.userId === user.id && byId.botId === bot.id) {
      return byId
    }
    return store.createThread({
      threadId: finalThreadId,
      userId: user.id,
      botId: bot.id,
      threadKey,
      sessionId: ensured?.sessionId ?? null,
      sessionEpoch: Number.isInteger(ensured?.sessionEpoch) ? ensured.sessionEpoch : 0,
    })
  }

  async function attachTerminalFiles(body, { userId, botId, threadId }) {
    if (!attachments || !threadId) return body
    if (body.status !== 'completed' && body.status !== 'stopped') return body
    try {
      const synced = await attachments.syncThreadFiles({ userId, botId, threadId })
      const botFiles = (synced?.publicFiles ?? []).filter(f => f.role === 'bot')
      if (botFiles.length > 0) {
        return { ...body, files: botFiles }
      }
    } catch (err) {
      warn('edge-gateway: syncThreadFiles failed for %s: %s', threadId, err?.message ?? err)
    }
    return body
  }

  async function sendMessage({
    user,
    token,
    bot,
    text = '',
    shareAction,
    attachmentIds = [],
    inlineAttachments = [],
    threadKey = 'default',
    waitMs = DEFAULT_WAIT_MS,
    idempotencyKey = null,
    mode = 'queue',
  }) {
    const cleanText = typeof text === 'string' ? text.trim() : ''
    const cleanAttIds = Array.isArray(attachmentIds) ? attachmentIds : []
    const cleanInlines = Array.isArray(inlineAttachments) ? inlineAttachments : []
    if (cleanText === '' && cleanAttIds.length === 0 && cleanInlines.length === 0) {
      throw gatewayError(400, 'edge/empty-message', 'Provide non-empty text, attachment_ids, or attachments.')
    }
    if (shareAction !== undefined && (typeof shareAction !== 'string' || !shareAction || shareAction.length > 80)) {
      throw gatewayError(400, 'edge/invalid-share-action', 'Unsupported share_action.')
    }
    const normalizedKey = normalizeThreadKey(threadKey)
    const cleanIdem = normalizeIdempotencyKey(idempotencyKey)
    const payloadHash = sendPayloadHash({
      botId: bot.id,
      threadKey: normalizedKey,
      text: cleanText,
      shareAction,
      attachmentIds: cleanAttIds,
      inlineAttachments: cleanInlines,
    })
    const clampedWaitMs = Number.isFinite(waitMs)
      ? Math.max(0, Math.min(MAX_WAIT_MS, Math.trunc(waitMs)))
      : DEFAULT_WAIT_MS
    const nowMs = now()

    // 1. Verify current auth/grant/externalAccess/!isMain BEFORE checking idempotency cache.
    const verified = await reverifyOrThrow({ userId: user.id, tokenId: token.id, botId: bot.id })

    // 2. Check idempotency key before resolving attachments, allocating thread, or consuming quotas.
    if (cleanIdem) {
      const existingKey = store.getIdempotencyKey(user.id, 'send_message', cleanIdem, nowMs)
      if (existingKey) {
        if (existingKey.payloadHash !== payloadHash) {
          return {
            isBusinessError: true,
            status: 409,
            body: { code: 409, error: 'edge/idempotency-conflict', message: 'idempotency_key was already used with a different payload.' },
          }
        }
        const linkedRun = existingKey.resourceId ? store.getRunForUser(user.id, existingKey.resourceId) : null
        if (linkedRun) {
          if (!TERMINAL_STATUSES.has(linkedRun.status) || gapRunIds.has(linkedRun.runId)) {
            await catchUpRun(linkedRun.runId)
          }
          await reverifyOrThrow({ userId: user.id, tokenId: token.id, botId: bot.id })
          const fresh = store.getRunForUser(user.id, linkedRun.runId) ?? linkedRun
          const body = await attachTerminalFiles(formatRunBody(fresh, { replayed: true }), { userId: user.id, botId: fresh.botId, threadId: fresh.threadId })
          return { isBusinessError: false, status: TERMINAL_STATUSES.has(fresh.status) ? 200 : 202, body }
        }
        if (existingKey.status === 'settled' && existingKey.response) {
          return { isBusinessError: false, status: existingKey.responseStatus ?? 200, body: { ...existingKey.response, replayed: true } }
        }
      }
    }

    if (shareAction !== undefined && !(shareAction === 'none' && !verified.bot.shareOptions?.length)
      && !verified.bot.shareOptions?.some(o => o.id === shareAction)) {
      throw gatewayError(409, 'edge/share-unavailable', '分享配置已变更或不可用，请重新选择分享操作。')
    }

    // 2b. Validate staged attachment_ids and decode inline attachments (if any).
    let resolvedAttachments = { descriptors: [], consumedAttachmentIds: [], ephemeralPaths: [] }
    if (cleanAttIds.length > 0 || cleanInlines.length > 0) {
      if (!attachments) {
        throw gatewayError(503, 'edge/attachments-unavailable', 'Attachment service is unavailable.')
      }
      resolvedAttachments = await attachments.resolveForSend({
        userId: verified.user.id,
        attachmentIds: cleanAttIds,
        inlineAttachments: cleanInlines,
        nowMs,
      })
    }

    // 3. Ensure isolated external thread.
    let thread
    try {
      thread = await ensureThread({ user: verified.user, bot: verified.bot, threadKey: normalizedKey })
    } catch (err) {
      attachments?.cleanupEphemeral(resolvedAttachments.ephemeralPaths)
      throw err
    }
    const runId = newRunId()
    const rootWorkId = makeRootWorkId(runId)
    const requestId = `ext:${thread.threadId}:${rootWorkId}`

    try {
      assertLease('create-run-atomic')
    } catch (err) {
      attachments?.cleanupEphemeral(resolvedAttachments.ephemeralPaths)
      throw err
    }

    // 4. Single-tx idempotency reservation + send_message quotas + single-flight thread lock.
    const created = store.createRunAtomic({
      userId: verified.user.id,
      scope: 'send_message',
      idempotencyKey: cleanIdem,
      payloadHash,
      expiresAt: nowMs + IDEM_TTL_MS,
      dailyQuota: verified.user.dailyQuota,
      maxConcurrentRuns: verified.user.maxConcurrentRuns,
      nowMs,
      run: {
        runId,
        botId: verified.bot.id,
        botName: verified.bot.name ?? '',
        threadId: thread.threadId,
        rootWorkId,
        sessionId: thread.sessionId ?? null,
        sessionEpoch: thread.sessionEpoch ?? 0,
        requestId,
        status: 'queued',
      },
    })

    if (created.conflict) {
      attachments?.cleanupEphemeral(resolvedAttachments.ephemeralPaths)
      return {
        isBusinessError: true,
        status: 409,
        body: { code: 409, error: created.code, message: created.message },
      }
    }
    if (created.threadBusy) {
      attachments?.cleanupEphemeral(resolvedAttachments.ephemeralPaths)
      return {
        isBusinessError: true,
        status: 409,
        body: {
          code: 409,
          error: created.code,
          message: created.message,
          ...(created.activeRunId ? { active_run_id: created.activeRunId } : {}),
        },
      }
    }
    if (created.quotaExceeded) {
      attachments?.cleanupEphemeral(resolvedAttachments.ephemeralPaths)
      return {
        isBusinessError: true,
        status: 429,
        body: { code: 429, error: created.code, message: created.message },
      }
    }
    if (created.replayed) {
      attachments?.cleanupEphemeral(resolvedAttachments.ephemeralPaths)
      const linkedRun = created.record.resourceId ? store.getRunForUser(verified.user.id, created.record.resourceId) : null
      if (linkedRun) {
        await reverifyOrThrow({ userId: user.id, tokenId: token.id, botId: bot.id })
        const body = await attachTerminalFiles(formatRunBody(linkedRun, { replayed: true }), { userId: user.id, botId: linkedRun.botId, threadId: linkedRun.threadId })
        return { isBusinessError: false, status: TERMINAL_STATUSES.has(linkedRun.status) ? 200 : 202, body }
      }
      return {
        isBusinessError: false,
        status: created.record.responseStatus ?? 202,
        body: created.record.response ? { ...created.record.response, replayed: true } : { status: 'queued', run_id: created.record.resourceId, replayed: true },
      }
    }

    const run = created.run

    // 5. Register short-waiter BEFORE dispatching so ultra-fast completions are never missed.
    let waitPromise = null
    if (clampedWaitMs > 0) {
      waitPromise = new Promise((resolve) => {
        const timer = setTimeout(() => {
          waiters.delete(runId)
          resolve({ timedOut: true })
        }, clampedWaitMs)
        timer.unref?.()
        waiters.set(runId, { resolve, timer })
      })
    }

    inFlightDispatch.add(runId)
    try {
      assertLease('send-external-message')
      const dispatched = await backend.sendExternalMessage({
        runId,
        rootWorkId,
        threadId: thread.threadId,
        botId: verified.bot.id,
        callerId: verified.user.id,
        requestId,
        text: cleanText,
        ...(shareAction !== undefined ? { shareAction } : {}),
        ...(resolvedAttachments.descriptors.length > 0 ? { attachments: resolvedAttachments.descriptors } : {}),
        mode: mode === 'steer' ? 'steer' : 'queue',
        lease,
      })
      attachments?.commitConsumed({
        attachmentIds: resolvedAttachments.consumedAttachmentIds,
        runId,
        ephemeralPaths: resolvedAttachments.ephemeralPaths,
      })
      if (dispatched && typeof dispatched === 'object') {
        applyHostUpdate({
          runId,
          rootWorkId,
          ...dispatched,
        })
      }
    } catch (err) {
      attachments?.cleanupEphemeral(resolvedAttachments.ephemeralPaths)
      const pending = waiters.get(runId)
      if (pending) {
        waiters.delete(runId)
        clearTimeout(pending.timer)
      }
      if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only' || err?.status === 503 || disposed || !isActive()) {
        throw leaseLostError(err?.message ?? 'Gateway write lease lost during dispatch.')
      }
      const isConflict = err?.status === 409 || err?.code === 'edge/thread-busy' || err?.code === 'edge/cancelled' || err?.code === 'bot/external-cancelled'
      const updated = store.updateRun(runId, {
        status: 'failed',
        needsInput: null,
        approvalSummary: null,
        error: { code: err?.code ?? 'edge/dispatch-failed', message: err?.message ?? 'Failed to dispatch message.' },
      })
      if (updated) settlePendingSendReceipt(updated)
      if (isConflict) {
        return {
          isBusinessError: true,
          status: 409,
          body: { code: 409, error: err?.code ?? 'edge/conflict', message: err?.message ?? 'Dispatch rejected.' },
        }
      }
      const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 ? err.status : 502
      return {
        isBusinessError: true,
        status,
        body: { code: status, error: err?.code ?? 'edge/dispatch-failed', message: err?.message ?? 'Failed to dispatch message.' },
      }
    } finally {
      inFlightDispatch.delete(runId)
    }

    if (waitPromise) {
      const result = await waitPromise
      if (result?.aborted) {
        throw leaseLostError('Gateway write lease lost while waiting for reply.')
      }
    }

    // 6. B3 post-short-wait re-verification BEFORE returning any reply body or status details.
    await reverifyOrThrow({ userId: user.id, tokenId: token.id, botId: bot.id })

    const latest = store.getRunForUser(user.id, runId) ?? run
    const body = await attachTerminalFiles(formatRunBody(latest), { userId: user.id, botId: latest.botId, threadId: latest.threadId })
    return {
      isBusinessError: false,
      status: TERMINAL_STATUSES.has(latest.status) ? 200 : 202,
      body,
    }
  }

  async function answerInput({
    user,
    token,
    runId,
    waitId,
    version,
    answer,
    idempotencyKey = null,
  }) {
    if (typeof runId !== 'string' || runId.trim() === '') {
      throw gatewayError(400, 'edge/invalid-run-id', 'run_id is required.')
    }
    if (typeof waitId !== 'string' || waitId.trim() === '') {
      throw gatewayError(400, 'edge/invalid-wait-id', 'wait_id is required.')
    }
    if (!Number.isInteger(version) || version < 0) {
      throw gatewayError(400, 'edge/invalid-version', 'version must be a non-negative integer.')
    }
    if (typeof answer !== 'string' || answer.trim() === '') {
      throw gatewayError(400, 'edge/empty-answer', 'answer must be a non-empty string.')
    }
    const cleanRunId = runId.trim()
    const cleanWaitId = waitId.trim()
    const cleanAnswer = answer.trim()
    const cleanIdem = normalizeIdempotencyKey(idempotencyKey)

    // Strictly enforce legacy_readonly = 0 and caller ownership.
    const run = store.getRunForUser(user.id, cleanRunId)
    if (!run) {
      return {
        isBusinessError: true,
        status: 404,
        body: { code: 404, error: 'edge/not-found', message: 'Run not found.' },
      }
    }

    // Replay order §4.3: (1) verify current auth/grant/externalAccess/!isMain (NO quota check!)
    await reverifyOrThrow({ userId: user.id, tokenId: token.id, botId: run.botId })

    const payloadDigest = answerPayloadHash({
      runId: cleanRunId,
      waitId: cleanWaitId,
      version,
      answer: cleanAnswer,
    })
    const opId = makeAnswerOpId(user.id, cleanIdem)
    const nowMs = now()

    // (2) Check idempotency_keys (409 on payload mismatch) & persist status='pending' BEFORE calling host.
    let recoveringPending = false
    if (cleanIdem) {
      assertLease('reserve-answer-idempotency')
      const reserved = store.reserveAnswerIdempotency({
        userId: user.id,
        scope: 'answer_input',
        idempotencyKey: cleanIdem,
        payloadHash: payloadDigest,
        resourceId: cleanWaitId,
        expiresAt: nowMs + IDEM_TTL_MS,
        nowMs,
      })
      if (reserved.conflict) {
        return {
          isBusinessError: true,
          status: 409,
          body: { code: 409, error: 'edge/idempotency-conflict', message: 'idempotency_key was already used with a different answer payload.' },
        }
      }
      if (reserved.replayed) {
        if (reserved.record.status === 'settled') {
          const st = reserved.record.responseStatus ?? 200
          const body = reserved.record.response ?? { ok: st < 400, run_id: cleanRunId, wait_id: cleanWaitId, version }
          return { isBusinessError: st >= 400, status: st, body: { ...body, replayed: true } }
        }
        // Prior pending receipt exists (e.g. crash before settling) -> recover via host waits.resolution_json!
        recoveringPending = true
      }
    }

    // (3) Check local question version ONLY for non-recovery requests; pending recovery must reach host.
    if (!recoveringPending && run.needsInput && run.needsInput.waitId === cleanWaitId && Number.isInteger(run.needsInput.version) && run.needsInput.version !== version) {
      const conflictBody = {
        code: 409,
        error: 'edge/question-version-conflict',
        message: 'Question version is stale.',
        expected_version: run.needsInput.version,
      }
      if (cleanIdem) {
        store.settleIdempotencyKey({
          userId: user.id,
          scope: 'answer_input',
          idempotencyKey: cleanIdem,
          resourceId: cleanWaitId,
          responseStatus: 409,
          response: conflictBody,
        })
      }
      return { isBusinessError: true, status: 409, body: conflictBody }
    }

    let hostResult
    try {
      assertLease('answer-external-question')
      hostResult = await backend.answerExternalQuestion({
        runId: run.runId,
        rootWorkId: run.rootWorkId,
        waitId: cleanWaitId,
        version,
        callerId: user.id,
        answer: cleanAnswer,
        opId,
        payloadDigest,
        lease,
      })
    } catch (err) {
      if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only' || err?.status === 503 || disposed || !isActive()) {
        throw leaseLostError(err?.message ?? 'Gateway write lease lost during answer_input.')
      }
      const isConflict = err?.status === 409 || String(err?.code ?? '').includes('conflict') || String(err?.code ?? '').includes('stale')
      const errStatus = isConflict ? 409 : (Number.isInteger(err?.status) ? err.status : 502)
      const errBody = {
        code: errStatus,
        error: err?.code ?? 'edge/answer-failed',
        message: err?.message ?? 'Failed to submit answer.',
      }
      if (isConflict) {
        void catchUpRun(run.runId)
      }
      if (cleanIdem) {
        try {
          assertLease('settle-answer-error')
          store.settleIdempotencyKey({
            userId: user.id,
            scope: 'answer_input',
            idempotencyKey: cleanIdem,
            resourceId: cleanWaitId,
            responseStatus: errStatus,
            response: errBody,
          })
        } catch { /* lease lost */ }
      }
      return { isBusinessError: true, status: errStatus, body: errBody }
    }

    assertLease('settle-answer-success')
    let updatedRun = store.getRunForUser(user.id, run.runId) ?? run
    if (hostResult?.snapshot) {
      updatedRun = applyHostUpdate({ runId: run.runId, rootWorkId: run.rootWorkId, ...hostResult.snapshot }) ?? updatedRun
    } else if (hostResult && typeof hostResult === 'object' && (hostResult.status || Number.isInteger(hostResult.stateVersion))) {
      updatedRun = applyHostUpdate({ runId: run.runId, rootWorkId: run.rootWorkId, ...hostResult }) ?? updatedRun
    }

    const respBody = {
      ok: true,
      run_id: updatedRun.runId,
      root_work_id: updatedRun.rootWorkId,
      wait_id: cleanWaitId,
      version,
      status: updatedRun.status,
      state_version: updatedRun.stateVersion ?? 0,
      ...(hostResult?.replayed || recoveringPending ? { replayed: true } : {}),
    }
    if (cleanIdem) {
      store.settleIdempotencyKey({
        userId: user.id,
        scope: 'answer_input',
        idempotencyKey: cleanIdem,
        resourceId: cleanWaitId,
        responseStatus: 200,
        response: respBody,
      })
    }
    return { isBusinessError: false, status: 200, body: respBody }
  }

  async function getRun({ user, token, runId }) {
    if (typeof runId !== 'string' || runId.trim() === '') {
      throw gatewayError(400, 'edge/invalid-run-id', 'run_id is required.')
    }
    const cleanRunId = runId.trim()
    let run = store.getRunForUser(user.id, cleanRunId)
    if (!run) {
      return {
        isBusinessError: true,
        status: 404,
        body: { code: 404, error: 'edge/not-found', message: 'Run not found.' },
      }
    }
    // B3: verify current authorization before reading snapshots or returning reply body.
    await reverifyOrThrow({ userId: user.id, tokenId: token.id, botId: run.botId })
    if (!TERMINAL_STATUSES.has(run.status) || gapRunIds.has(cleanRunId)) {
      await catchUpRun(cleanRunId)
      await reverifyOrThrow({ userId: user.id, tokenId: token.id, botId: run.botId })
      run = store.getRunForUser(user.id, cleanRunId) ?? run
    }
    const body = await attachTerminalFiles(formatRunBody(run), { userId: user.id, botId: run.botId, threadId: run.threadId })
    return { isBusinessError: false, status: 200, body }
  }

  async function listFiles({ user, token, bot, threadKey = 'default' }) {
    const normalizedKey = normalizeThreadKey(threadKey)
    await reverifyOrThrow({ userId: user.id, tokenId: token.id, botId: bot.id })
    const thread = store.getActiveThread(user.id, bot.id, normalizedKey)
    if (!thread) {
      return {
        isBusinessError: false,
        status: 200,
        body: { bot_id: bot.id, thread_key: normalizedKey, thread_id: null, files: [] },
      }
    }
    const synced = attachments
      ? await attachments.syncThreadFiles({ userId: user.id, botId: bot.id, threadId: thread.threadId })
      : { publicFiles: [] }
    await reverifyOrThrow({ userId: user.id, tokenId: token.id, botId: bot.id })
    return {
      isBusinessError: false,
      status: 200,
      body: {
        bot_id: bot.id,
        thread_key: normalizedKey,
        thread_id: thread.threadId,
        files: synced.publicFiles ?? [],
      },
    }
  }

  async function readMessages({ user, token, bot, threadKey = 'default', afterCursor = null, limit = 30 }) {
    const normalizedKey = normalizeThreadKey(threadKey)
    const clampedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(100, limit)) : 30
    await reverifyOrThrow({ userId: user.id, tokenId: token.id, botId: bot.id })

    const thread = store.getActiveThread(user.id, bot.id, normalizedKey)
    if (!thread) {
      return {
        isBusinessError: false,
        status: 200,
        body: {
          bot_id: bot.id,
          thread_key: normalizedKey,
          thread_id: null,
          items: [],
          cursor: null,
          has_more: false,
        },
      }
    }

    const res = await backend.listMessagesAfter(bot.id, {
      threadId: thread.threadId,
      ...(thread.sessionId ? { sessionId: thread.sessionId } : {}),
      ...(afterCursor ? { cursor: afterCursor } : {}),
      limit: clampedLimit,
    })

    // B3: re-verify authorization BEFORE returning message history.
    await reverifyOrThrow({ userId: user.id, tokenId: token.id, botId: bot.id })

    if (res?.sessionId && res.sessionId !== thread.sessionId) {
      assertLease('update-thread-session')
      store.updateThread(thread.threadId, {
        sessionId: res.sessionId,
        ...(Number.isInteger(res.sessionEpoch) ? { sessionEpoch: res.sessionEpoch } : {}),
      })
    }

    const rawItems = Array.isArray(res?.items) ? res.items : []
    const needsFileSync = Boolean(attachments) && rawItems.some(it =>
      (Array.isArray(it?.presentedFiles) && it.presentedFiles.length > 0)
      || (Array.isArray(it?.imageRefs) && it.imageRefs.length > 0)
      || (Array.isArray(it?.fileRefs) && it.fileRefs.length > 0),
    )
    let fileBySourceKey = null
    if (needsFileSync) {
      try {
        const synced = await attachments.syncThreadFiles({ userId: user.id, botId: bot.id, threadId: thread.threadId })
        fileBySourceKey = synced?.bySourceKey ?? null
      } catch (err) {
        warn('edge-gateway: readMessages syncThreadFiles failed for %s: %s', thread.threadId, err?.message ?? err)
      }
      await reverifyOrThrow({ userId: user.id, tokenId: token.id, botId: bot.id })
    }
    const items = rawItems.map((it) => {
      if (!it || typeof it !== 'object') return it
      const { presentedFiles, imageRefs, fileRefs, ...rest } = it
      if (!fileBySourceKey) return rest
      const mappedFiles = []
      const seenFileIds = new Set()
      const pushByKey = (key) => {
        const found = fileBySourceKey.get(key)
        if (found && !seenFileIds.has(found.file_id)) {
          seenFileIds.add(found.file_id)
          mappedFiles.push(found)
        }
      }
      if (Array.isArray(presentedFiles)) {
        for (const f of presentedFiles) {
          if (f && Number.isInteger(f.seq) && Number.isInteger(f.index)) {
            pushByKey(`presented:${f.sessionId || it.sessionId}:${f.seq}:${f.index}`)
          }
        }
      }
      if (Array.isArray(imageRefs)) {
        for (const r of imageRefs) if (r?.attachmentId) pushByKey(`image:${r.attachmentId}`)
      }
      if (Array.isArray(fileRefs)) {
        for (const r of fileRefs) if (r?.attachmentId) pushByKey(`file:${r.attachmentId}`)
      }
      return mappedFiles.length > 0 ? { ...rest, files: mappedFiles } : rest
    })

    return {
      isBusinessError: false,
      status: 200,
      body: {
        bot_id: bot.id,
        thread_key: normalizedKey,
        thread_id: thread.threadId,
        ...(res?.sessionId ? { session_id: res.sessionId } : {}),
        ...(res?.sessionChanged ? { session_changed: true } : {}),
        items,
        cursor: res?.cursor ?? null,
        has_more: Boolean(res?.hasMore),
      },
    }
  }

  async function cancelRun({ user, token, runId }) {
    if (typeof runId !== 'string' || runId.trim() === '') {
      throw gatewayError(400, 'edge/invalid-run-id', 'run_id is required.')
    }
    const cleanRunId = runId.trim()
    const run = store.getRunForUser(user.id, cleanRunId)
    if (!run) {
      return {
        isBusinessError: true,
        status: 404,
        body: { code: 404, error: 'edge/not-found', message: 'Run not found.' },
      }
    }
    await reverifyOrThrow({ userId: user.id, tokenId: token.id })
    if (TERMINAL_STATUSES.has(run.status)) {
      return { isBusinessError: false, status: 200, body: formatRunBody(run) }
    }
    assertLease('cancel-external-run')
    const res = await backend.cancelExternalRun({
      runId: run.runId,
      rootWorkId: run.rootWorkId,
      ...(run.sessionId ? { expectedSessionId: run.sessionId } : {}),
      lease,
    })
    assertLease('persist-cancel-result')
    const updated = res?.snapshot
      ? (applyHostUpdate({ runId: run.runId, rootWorkId: run.rootWorkId, ...res.snapshot }) ?? store.getRun(run.runId))
      : (applyHostUpdate({ runId: run.runId, rootWorkId: run.rootWorkId, status: normalizeHostStatus(res?.status) ?? 'stopping', ...(Number.isInteger(res?.stateVersion) ? { stateVersion: res.stateVersion } : {}) }) ?? store.getRun(run.runId))
    return { isBusinessError: false, status: 200, body: formatRunBody(updated ?? run) }
  }

  async function adminSendMessage({ threadId, text = '', attachments = [], answeredBy = 'desktop', shareDecision } = {}) {
    const cleanThreadId = typeof threadId === 'string' ? threadId.trim() : ''
    if (!cleanThreadId) {
      throw gatewayError(400, 'edge/invalid-thread-id', 'threadId is required.')
    }
    const cleanText = typeof text === 'string' ? text.trim() : ''
    const cleanAttachments = Array.isArray(attachments) ? attachments : []
    if (cleanText === '' && cleanAttachments.length === 0) {
      throw gatewayError(400, 'edge/empty-message', 'Provide non-empty text or attachments.')
    }
    assertLease('admin-send-external')
    const thread = store.getThread(cleanThreadId)
    if (!thread) {
      throw gatewayError(404, 'edge/not-found', 'External thread not found.')
    }
    if (thread.archivedAt !== null) {
      throw gatewayError(409, 'edge/thread-archived', 'External thread is archived.')
    }
    const bot = await backend.getBot(thread.botId)
    if (!bot || bot.isMain === true || bot.externalAccess !== true) {
      throw gatewayError(403, 'edge/bot-unavailable', 'External access is disabled for this Bot.')
    }
    const runId = newRunId()
    const rootWorkId = makeRootWorkId(runId)
    const requestId = `ext-admin:${thread.threadId}:${rootWorkId}`
    const normalizedAnsweredBy = answeredBy === 'desktop' || answeredBy === 'external' ? answeredBy : 'desktop'
    assertLease('admin-create-run-atomic')
    const created = store.createRunAtomic({
      userId: thread.userId,
      scope: 'admin_send',
      idempotencyKey: null,
      dailyQuota: 0,
      maxConcurrentRuns: 0,
      nowMs: now(),
      run: {
        runId,
        botId: bot.id,
        botName: bot.name ?? '',
        threadId: thread.threadId,
        rootWorkId,
        sessionId: thread.sessionId ?? null,
        sessionEpoch: thread.sessionEpoch ?? 0,
        requestId,
        status: 'queued',
      },
    })
    if (created.threadBusy) {
      throw gatewayError(409, created.code, created.message)
    }
    if (created.conflict || created.quotaExceeded) {
      throw gatewayError(409, created.code, created.message)
    }
    inFlightDispatch.add(runId)
    try {
      assertLease('admin-send-dispatch')
      const dispatched = await backend.sendExternalMessage({
        runId,
        rootWorkId,
        threadId: thread.threadId,
        botId: bot.id,
        callerId: thread.userId,
        requestId,
        text: cleanText,
        ...(cleanAttachments.length > 0 ? { attachments: cleanAttachments } : {}),
        answeredBy: normalizedAnsweredBy,
        ...(shareDecision !== undefined ? { shareDecision } : {}),
        mode: 'queue',
        lease,
      })
      const updated = dispatched && typeof dispatched === 'object'
        ? (applyHostUpdate({
            runId,
            rootWorkId,
            ...dispatched,
            ...(dispatched.snapshot && typeof dispatched.snapshot === 'object' ? dispatched.snapshot : {}),
          }) ?? store.getRun(runId))
        : store.getRun(runId)
      return {
        ok: true,
        runId,
        rootWorkId,
        threadId: thread.threadId,
        status: updated?.status ?? 'queued',
      }
    } catch (err) {
      if (err?.code === 'ELOCKLOST' || err?.code === 'bot/read-only' || err?.status === 503 || disposed || !isActive()) {
        throw leaseLostError(err?.message ?? 'Gateway write lease lost during dispatch.')
      }
      store.updateRun(runId, {
        status: 'failed',
        needsInput: null,
        approvalSummary: null,
        error: { code: err?.code ?? 'edge/dispatch-failed', message: err?.message ?? 'Failed to dispatch message.' },
      })
      throw err
    } finally {
      inFlightDispatch.delete(runId)
    }
  }

  async function adminCancelRun({ runId, rootWorkId }) {
    if (typeof runId !== 'string' || runId.trim() === '') {
      throw gatewayError(400, 'edge/invalid-run-id', 'runId is required.')
    }
    const cleanRunId = runId.trim()
    const run = store.getRun(cleanRunId)
    if (!run) {
      throw gatewayError(404, 'edge/not-found', 'Run not found.')
    }
    if (rootWorkId && run.rootWorkId !== rootWorkId) {
      throw gatewayError(409, 'edge/root-work-mismatch', 'rootWorkId does not match run.')
    }
    if (TERMINAL_STATUSES.has(run.status)) {
      return { ok: true, ...formatRunBody(run) }
    }
    assertLease('admin-cancel-external-run')
    const res = await backend.cancelExternalRun({
      runId: run.runId,
      rootWorkId: run.rootWorkId,
      ...(run.sessionId ? { expectedSessionId: run.sessionId } : {}),
      lease,
    })
    assertLease('admin-persist-cancel-result')
    const updated = res?.snapshot
      ? (applyHostUpdate({ runId: run.runId, rootWorkId: run.rootWorkId, ...res.snapshot }) ?? store.getRun(run.runId))
      : (applyHostUpdate({ runId: run.runId, rootWorkId: run.rootWorkId, status: normalizeHostStatus(res?.status) ?? 'stopping', ...(Number.isInteger(res?.stateVersion) ? { stateVersion: res.stateVersion } : {}) }) ?? store.getRun(run.runId))
    return { ok: true, ...formatRunBody(updated ?? run) }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    offBackend?.()
    for (const waiter of waiters.values()) {
      clearTimeout(waiter.timer)
      waiter.resolve({ aborted: true })
    }
    waiters.clear()
    inFlightDispatch.clear()
    gapRunIds.clear()
    eventBuffer.length = 0
  }

  return {
    ready,
    sendMessage,
    answerInput,
    getRun,
    readMessages,
    listFiles,
    cancelRun,
    adminSendMessage,
    adminCancelRun,
    dispose,
  }
}
