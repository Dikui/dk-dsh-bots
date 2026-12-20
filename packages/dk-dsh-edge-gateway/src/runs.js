// Run coordinator: Idempotency-Key replay, daily/concurrency quotas, single-step inline
// image validation, short synchronous wait (`waitMs`), async `runId` fallback, and push
// suppression when results were already delivered synchronously.
import { randomBytes, randomUUID } from 'node:crypto'

export const DEFAULT_WAIT_MS = 12_000
export const MAX_WAIT_MS = 25_000
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'stopped'])
const DAY_MS = 24 * 60 * 60 * 1000

const newRunId = () => `run_${randomBytes(6).toString('hex')}`

function gatewayError(status, code, message) {
  return Object.assign(new Error(message), { status, code })
}

function decodeCanonicalImageBase64(raw) {
  if (typeof raw !== 'string') return { invalid: true }
  const cleaned = raw.trim().replace(/^data:[^;]+;base64,/, '')
  if (cleaned === '' || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    return { invalid: true }
  }
  const bytes = Buffer.from(cleaned, 'base64')
  if (bytes.length === 0) return { invalid: true }
  if (bytes.length > MAX_INLINE_IMAGE_BYTES) return { tooLarge: true }
  return { data: cleaned, size: bytes.length }
}

function formatRunResponse(run) {
  const base = {
    status: run.status,
    runId: run.runId,
    botId: run.botId,
    botName: run.botName,
  }
  if (run.status === 'completed') {
    return { ...base, reply: run.replyText, ...(run.cursor ? { cursor: run.cursor } : {}) }
  }
  if (run.status === 'failed') {
    return { ...base, error: run.error?.message ?? 'Turn failed', ...(run.error?.code ? { errorCode: run.error.code } : {}) }
  }
  if (run.status === 'stopped') {
    return { ...base, reply: run.replyText, message: '任务已取消' }
  }
  return { ...base, message: '正在后台继续处理，完成后会推送通知' }
}

export function createRunCoordinator({ store, backend, pushDispatcher, sharedBotIds = new Set() }) {
  const sharedBotSet = sharedBotIds instanceof Set ? sharedBotIds : new Set(Array.isArray(sharedBotIds) ? sharedBotIds : [])
  const waiters = new Map() // runId -> { resolve, timer }
  const returnedSync = new Set() // runId set where the client already received the terminal response

  const resolveWaiter = (run) => {
    const waiter = waiters.get(run.runId)
    if (!waiter) return false
    waiters.delete(run.runId)
    clearTimeout(waiter.timer)
    returnedSync.add(run.runId)
    waiter.resolve(run)
    return true
  }

  const settleRun = (run, patch) => {
    const updated = store.updateRun(run.runId, patch)
    if (!updated) return
    const deliveredSync = resolveWaiter(updated)
    if (!deliveredSync && !returnedSync.has(updated.runId) && (updated.status === 'completed' || updated.status === 'failed')) {
      void pushDispatcher?.notifyRunTerminal(updated)
    }
    if (deliveredSync) returnedSync.delete(updated.runId)
  }

  const matchRunForEvent = (event) => {
    if (Array.isArray(event.requestIds)) {
      for (const reqId of event.requestIds) {
        const matched = store.getRunByRequestId(reqId)
        if (matched && !TERMINAL_STATUSES.has(matched.status)) return matched
      }
    }
    const active = store.listActiveRunsByBot(event.botId)
    if (Number.isInteger(event.turn)) {
      const byTurn = active.find(run => run.turn === event.turn)
      if (byTurn) return byTurn
    }
    return active[0] ?? null
  }

  const offBackend = backend.subscribe((event) => {
    if (!event || typeof event !== 'object') return
    if (event.type === 'turn.started') {
      const run = matchRunForEvent(event)
      if (run) {
        store.updateRun(run.runId, {
          status: 'running',
          sessionId: event.sessionId ?? null,
          turn: Number.isInteger(event.turn) ? event.turn : null,
        })
      }
      return
    }
    if (event.type === 'turn.completed' || event.type === 'turn.failed' || event.type === 'turn.stopped') {
      const run = matchRunForEvent(event)
      if (!run) return
      const status = event.type === 'turn.completed'
        ? 'completed'
        : event.type === 'turn.stopped'
          ? 'stopped'
          : 'failed'
      const cursor = event.sessionId && Number.isInteger(event.seq)
        ? Buffer.from(JSON.stringify({ s: event.sessionId, q: event.seq }), 'utf8').toString('base64url')
        : null
      settleRun(run, {
        status,
        sessionId: event.sessionId ?? null,
        turn: Number.isInteger(event.turn) ? event.turn : null,
        replyText: typeof event.reply === 'string' ? event.reply : '',
        cursor,
        error: status === 'failed' ? (event.error ?? { code: 'turn/failed', message: 'Turn failed' }) : null,
      })
    }
  })

  async function startTurn({
    user,
    botId,
    botName,
    text = '',
    mode = 'queue',
    imageBase64,
    imageMime,
    waitMs = DEFAULT_WAIT_MS,
    idempotencyKey,
  }) {
    const cleanKey = typeof idempotencyKey === 'string' && idempotencyKey.trim() !== ''
      ? idempotencyKey.trim().slice(0, 200)
      : null

    if (cleanKey) {
      const existing = store.getRunByIdempotency(user.id, cleanKey)
      if (existing) {
        if (existing.botId !== botId) {
          throw gatewayError(409, 'edge/idempotency-conflict', 'Idempotency-Key was already used for another Bot.')
        }
        return {
          httpStatus: TERMINAL_STATUSES.has(existing.status) ? 200 : 202,
          body: formatRunResponse(existing),
          replayed: true,
        }
      }
    }

    if (user.maxConcurrentRuns !== 0) {
      const maxConcurrent = Number.isInteger(user.maxConcurrentRuns) && user.maxConcurrentRuns > 0 ? user.maxConcurrentRuns : 4
      const activeCount = store.countActiveRunsByUser(user.id)
      if (activeCount >= maxConcurrent) {
        throw gatewayError(429, 'edge/concurrency-limit', 'Too many concurrent runs in progress.')
      }
    }
    if (user.dailyQuota !== 0) {
      const dailyQuota = Number.isInteger(user.dailyQuota) && user.dailyQuota > 0 ? user.dailyQuota : 200
      const dayCount = store.countRunsByUserSince(user.id, Date.now() - DAY_MS)
      if (dayCount >= dailyQuota) {
        throw gatewayError(429, 'edge/daily-quota', 'Daily quota exceeded.')
      }
    }

    const cleanText = typeof text === 'string' ? text.trim() : ''
    const images = []
    if (imageBase64 !== undefined && imageBase64 !== null && imageBase64 !== '') {
      const mime = String(imageMime ?? 'image/jpeg').trim().toLowerCase()
      if (!ALLOWED_IMAGE_MIMES.has(mime)) {
        throw gatewayError(400, 'edge/invalid-image', 'Unsupported imageMime.')
      }
      const decoded = decodeCanonicalImageBase64(imageBase64)
      if (decoded.tooLarge) throw gatewayError(413, 'edge/image-too-large', 'Inline image exceeds 4 MB limit.')
      if (decoded.invalid) throw gatewayError(400, 'edge/invalid-image', 'Invalid imageBase64 payload.')
      images.push({ mediaType: mime, data: decoded.data })
    }
    if (cleanText === '' && images.length === 0) {
      throw gatewayError(400, 'edge/empty-message', 'Provide text or imageBase64.')
    }

    const shared = sharedBotSet.has(botId) || store.isBotShared(botId)
    const outboundText = cleanText === '' ? '' : (shared ? `[${user.name}] ${cleanText}` : cleanText)
    const runId = newRunId()
    const requestId = `edge:${randomUUID()}`
    const normalizedMode = mode === 'steer' ? 'steer' : 'queue'
    const clampedWaitMs = Number.isFinite(waitMs) ? Math.max(0, Math.min(MAX_WAIT_MS, Math.trunc(waitMs))) : DEFAULT_WAIT_MS

    const run = store.createRun({
      runId,
      userId: user.id,
      botId,
      botName: botName ?? '',
      idempotencyKey: cleanKey,
      requestId,
      status: 'running',
    })

    // Register the short-wait listener before dispatching so ultra-fast completions are never missed.
    let waitPromise = null
    if (clampedWaitMs > 0) {
      waitPromise = new Promise((resolve) => {
        const timer = setTimeout(() => {
          waiters.delete(runId)
          resolve(null)
        }, clampedWaitMs)
        timer.unref?.()
        waiters.set(runId, { resolve, timer })
      })
    }

    try {
      const delivered = await backend.sendMessage({
        botId,
        text: outboundText,
        images,
        requestId,
        mode: normalizedMode,
      })
      if (delivered?.sessionId) {
        store.updateRun(runId, { sessionId: delivered.sessionId, status: store.getRun(runId)?.status ?? 'running' })
      }
    } catch (error) {
      const pending = waiters.get(runId)
      if (pending) {
        waiters.delete(runId)
        clearTimeout(pending.timer)
      }
      const failed = store.updateRun(runId, {
        status: 'failed',
        error: { code: error?.code ?? 'edge/dispatch-failed', message: error?.message ?? 'Failed to dispatch message' },
      })
      throw gatewayError(error?.code === 'bot/read-only' ? 503 : 502, failed.error.code, failed.error.message)
    }

    if (waitPromise) {
      const settled = await waitPromise
      if (settled) {
        return { httpStatus: 200, body: formatRunResponse(settled), replayed: false }
      }
    }

    const latest = store.getRun(runId) ?? run
    if (TERMINAL_STATUSES.has(latest.status)) {
      returnedSync.add(runId)
      return { httpStatus: 200, body: formatRunResponse(latest), replayed: false }
    }
    return { httpStatus: 202, body: formatRunResponse(latest), replayed: false }
  }

  function getRun(userId, runId) {
    const run = store.getRun(runId)
    if (!run || run.userId !== userId) throw gatewayError(404, 'edge/not-found', 'Run not found.')
    return formatRunResponse(run)
  }

  async function cancelRun(userId, runId) {
    const run = store.getRun(runId)
    if (!run || run.userId !== userId) throw gatewayError(404, 'edge/not-found', 'Run not found.')
    if (TERMINAL_STATUSES.has(run.status)) return formatRunResponse(run)
    await backend.stopBot(run.botId)
    const updated = store.updateRun(runId, { status: 'stopped' })
    resolveWaiter(updated)
    return formatRunResponse(updated)
  }

  function dispose() {
    offBackend?.()
    for (const waiter of waiters.values()) {
      clearTimeout(waiter.timer)
      waiter.resolve(null)
    }
    waiters.clear()
    returnedSync.clear()
  }

  return { startTurn, getRun, cancelRun, dispose }
}
