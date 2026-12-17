// Exponential backoff schedule for reconnecting IM transports and polling loops.
export const RETRY_DELAYS_MS = [250, 500, 1_000, 2_000, 5_000, 15_000, 30_000]

export const retryDelay = (attempt) => {
  const index = Math.min(Math.max(Math.trunc(Number(attempt) || 0), 0), RETRY_DELAYS_MS.length - 1)
  return RETRY_DELAYS_MS[index]
}

// Unref'd sleep for stopped adapters: never holds the Node process open, cancels on signal.
export const retryWait = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) {
    reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'))
    return
  }
  const onAbort = () => {
    clearTimeout(timer)
    reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'))
  }
  const timer = setTimeout(() => {
    signal?.removeEventListener?.('abort', onAbort)
    resolve()
  }, Math.max(0, Number(ms) || 0))
  timer.unref?.()
  signal?.addEventListener?.('abort', onAbort, { once: true })
})

// Signal-aware sleep that settles cleanly on abort without throwing or leaking timers.
export const sleepWithSignal = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) {
    resolve(false)
    return
  }
  const onAbort = () => {
    clearTimeout(timer)
    resolve(false)
  }
  const timer = setTimeout(() => {
    signal?.removeEventListener?.('abort', onAbort)
    resolve(true)
  }, Math.max(0, Number(ms) || 0))
  timer.unref?.()
  signal?.addEventListener?.('abort', onAbort, { once: true })
})
