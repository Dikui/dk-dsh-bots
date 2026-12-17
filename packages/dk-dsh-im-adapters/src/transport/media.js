// Shared inbound/outbound media helpers for IM platform adapters:
// strict magic-byte detection (png/jpeg/gif/webp), size-capped downloads with
// stream cancellation, full-lifecycle HTTP deadlines, and per-chat ordering queues.

export const IMAGE_LIMIT = 20 * 1024 * 1024
export const FILE_LIMIT = 50 * 1024 * 1024
export const MEDIA_TIMEOUT_MS = 20_000
export const FETCH_TIMEOUT_MS = 60_000

export function mediaSignal(signal, timeoutMs = MEDIA_TIMEOUT_MS) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout
}

export function fetchTimeoutOf(env, fallback = FETCH_TIMEOUT_MS) {
  const configured = Number(env?.config?.fetchTimeoutMs)
  return Number.isFinite(configured) && configured > 0 ? configured : fallback
}

export function raceSignal(promise, signal) {
  if (signal === undefined) return promise
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(signal.aborted ? signal.reason : error)
      },
    )
  })
}

export function boundedFetch(fetchImpl = (...args) => globalThis.fetch(...args), timeoutMs = FETCH_TIMEOUT_MS) {
  return async (url, init) => {
    if (init?.signal != null) return fetchImpl(url, init)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new DOMException('The request timed out', 'TimeoutError')), timeoutMs)
    timer.unref?.()
    try {
      return await fetchImpl(url, { ...init, signal: controller.signal })
    } finally {
      clearTimeout(timer)
    }
  }
}

// Keeps the timeout timer armed across BOTH response headers and body consumption,
// always cancelling unconsumed response bodies and clearing the timer in finally.
export async function fetchWithDeadline(fetchImpl, url, init, consume, timeoutMs = FETCH_TIMEOUT_MS) {
  const parent = init?.signal ?? undefined
  const controller = new AbortController()
  const signal = parent === undefined ? controller.signal : AbortSignal.any([parent, controller.signal])
  const timer = setTimeout(() => controller.abort(new DOMException('The request timed out', 'TimeoutError')), timeoutMs)
  timer.unref?.()
  let response
  let failed = false
  try {
    response = await fetchImpl(url, { ...init, signal })
    return await consume(response, signal)
  } catch (error) {
    failed = true
    throw error
  } finally {
    try {
      if (response !== undefined && (failed || response.bodyUsed !== true)) {
        await raceSignal(discardBody(response), signal).catch(() => {})
      }
    } finally {
      clearTimeout(timer)
    }
  }
}

// Parses a JSON response body while keeping transport/abort/timeout errors distinct
// from JSON syntax errors.
export async function readJson(response, { allowInvalid = false, signal } = {}) {
  const raw = typeof response.text === 'function'
    ? await raceSignal(response.text(), signal)
    : undefined
  if (signal?.aborted) throw signal.reason
  if (raw === undefined) {
    try {
      const value = await raceSignal(response.json(), signal)
      if (signal?.aborted) throw signal.reason
      return { ok: true, value }
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      if (allowInvalid && error instanceof SyntaxError) return { ok: false, value: {} }
      throw error
    }
  }
  try {
    return { ok: true, value: JSON.parse(raw), raw }
  } catch (error) {
    if (allowInvalid) return { ok: false, value: {}, raw }
    throw error
  }
}

export async function timedFetch(fetchImpl, url, init, timeoutMs = FETCH_TIMEOUT_MS, consume) {
  if (typeof consume === 'function') return fetchWithDeadline(fetchImpl, url, init, consume, timeoutMs)
  const parent = init?.signal ?? undefined
  const controller = new AbortController()
  const signal = parent === undefined ? controller.signal : AbortSignal.any([parent, controller.signal])
  const timer = setTimeout(() => controller.abort(new DOMException('The request timed out', 'TimeoutError')), timeoutMs)
  timer.unref?.()
  try {
    return await fetchImpl(url, { ...init, signal })
  } finally {
    clearTimeout(timer)
  }
}

export function isHttpUrl(raw) {
  try {
    const { protocol } = new URL(String(raw ?? ''))
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

export function fileExtension(name) {
  const match = /\.([a-z0-9]+)$/i.exec(String(name ?? '').trim())
  return match ? match[1].toLowerCase() : ''
}

export function detectImageMediaType(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? [])
  const at = (offset, ...seq) => buf.length >= offset + seq.length && seq.every((b, i) => buf[offset + i] === b)
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png'
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (at(0, 0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || at(0, 0x47, 0x49, 0x46, 0x38, 0x39, 0x61)) return 'image/gif'
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp'
  return undefined
}

export async function discardBody(response) {
  await response?.body?.cancel?.().catch(() => {})
}

export async function readCappedBytes(response, limit) {
  const declared = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    await discardBody(response)
    return { overLimit: true }
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buf = Buffer.from(await response.arrayBuffer())
    return buf.length > limit ? { overLimit: true } : { bytes: buf }
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = Buffer.isBuffer(value)
        ? value
        : Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      total += chunk.length
      if (total > limit) {
        await reader.cancel().catch(() => {})
        return { overLimit: true }
      }
      chunks.push(chunk)
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock?.()
  }
  return { bytes: Buffer.concat(chunks, total) }
}

// Serializes async handlers per chat key without creating orphan rejection chains.
export function createChatQueue() {
  const queues = new Map()
  return (key, run) => {
    const prev = queues.get(key) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(run)
    queues.set(key, next)
    const cleanup = () => { if (queues.get(key) === next) queues.delete(key) }
    next.then(cleanup, cleanup)
    return next
  }
}
