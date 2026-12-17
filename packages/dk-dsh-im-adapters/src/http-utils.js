// Shared HTTP / error-taxonomy helpers for the 6 IM platform adapters.
import { PlatformError } from './core-bridge.js'

export function resolveFetch(config = {}) {
  if (typeof config.fetch === 'function') return config.fetch
  return (...args) => globalThis.fetch(...args)
}

export function isAbortOrTimeout(error) {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

export function parseRetryAfterMs(headers, bodySeconds) {
  if (typeof bodySeconds === 'number' && Number.isFinite(bodySeconds) && bodySeconds > 0) {
    return Math.ceil(bodySeconds * 1000)
  }
  const raw = headers?.get?.('retry-after')?.trim()
  if (!raw) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds * 1000)
  const at = Date.parse(raw)
  if (Number.isNaN(at)) return undefined
  const delta = at - Date.now()
  return Number.isFinite(delta) && delta > 0 ? Math.ceil(delta) : undefined
}

export function classifyStatus(status, message, { code, retryAfterMs, published, cause } = {}) {
  const verdict = published ?? (status >= 400 && status < 500 ? 'no' : 'unknown')
  if (status === 401 || status === 403) {
    return new PlatformError('permission', message, { code, published: verdict, cause })
  }
  if (status === 404) {
    return new PlatformError('not-found', message, { code, published: verdict, cause })
  }
  if (status === 429) {
    return new PlatformError('rate-limit', message, { code, retryAfterMs, published: verdict, cause })
  }
  if (status === 408 || status >= 500) {
    return new PlatformError('retryable', message, { code, retryAfterMs, published: verdict, cause })
  }
  return new PlatformError('invalid', message, { code, published: verdict, cause })
}

export function classifyCommonError(error) {
  if (PlatformError.is(error)) return error
  if (isAbortOrTimeout(error) || isAbortOrTimeout(error?.cause)) {
    const published = error?.published ?? 'unknown'
    return new PlatformError('fatal', error?.message || 'the request was cancelled', { published, cause: error })
  }
  if (error?.unknown === true) {
    return new PlatformError('retryable', error.message || 'request outcome unknown', {
      code: error.code ?? error.status,
      published: 'unknown',
      cause: error,
    })
  }
  if (error?.stopped === true) {
    return new PlatformError('fatal', error.message || 'adapter stopped', { published: 'no', cause: error })
  }
  const status = typeof error?.status === 'number' ? error.status : undefined
  const retryAfterMs = typeof error?.retryAfterMs === 'number'
    ? error.retryAfterMs
    : (typeof error?.retryAfter === 'number' && Number.isFinite(error.retryAfter) && error.retryAfter > 0
      ? Math.ceil(error.retryAfter * 1000)
      : undefined)
  if (error?.permanent === true && status === undefined) {
    return new PlatformError('invalid', error?.message || 'platform rejected request', {
      code: error?.code,
      published: error?.published ?? 'no',
      cause: error,
    })
  }
  if (status !== undefined) {
    return classifyStatus(status, error?.message || `HTTP ${status}`, {
      code: error?.code ?? status,
      retryAfterMs,
      published: error?.published ?? (status >= 400 && status < 500 ? 'no' : 'unknown'),
      cause: error,
    })
  }
  return new PlatformError('retryable', error instanceof Error ? error.message : String(error), {
    code: error?.code,
    retryAfterMs,
    published: error?.published ?? 'unknown',
    cause: error,
  })
}
