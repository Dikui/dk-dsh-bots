// DSH 0.4.x dispatches every attempt completion as `agent/request-finish`:
// failures are carried by `payload.reason.failure` under `reason.kind`
// `error`/`aborted`, and the serving provider is `payload.config.provider`.
// Register on `agent/request-finish`, adapting only failed attempts to the
// `{ failure, provider }` shape listeners expect so successful finishes always
// delegate with `next()`.
export function onRequestFailure(ctx, listener, options) {
  if (typeof ctx?.on !== 'function') return
  ctx.on('agent/request-finish', async (payload, next) => {
    const reason = payload?.reason
    // A user cancellation (the turn signal is aborted) is not a failed attempt
    // to retry or recover from. A provider-side `aborted` finish without that
    // signal is still a failure and follows the ordinary recovery path.
    if (reason?.kind === 'aborted' && payload.signal?.aborted) return next()
    if ((reason?.kind !== 'error' && reason?.kind !== 'aborted') || reason.failure === undefined) return next()
    // Some listeners temporarily replace `failure` before delegating to DSH's
    // retry policy and restore it afterwards. DSH 0.4 freezes `payload.reason`
    // and `reason.failure`, while the outer `payload` is mutable and the loop
    // keeps its own local `finish` reference. Swap `payload.reason` for the
    // duration of the listener and restore it on exit.
    let failure = reason.failure
    const adapted = { ...payload }
    Object.defineProperties(adapted, {
      failure: {
        enumerable: true,
        get: () => failure,
        set: (value) => {
          failure = value
          if (value === reason.failure) {
            if (payload.reason !== reason) payload.reason = reason
          } else {
            payload.reason = { ...reason, failure: value }
          }
          adapted.reason = payload.reason
        },
      },
      provider: {
        enumerable: true,
        get: () => payload.config?.provider,
      },
    })
    try {
      return await listener(adapted, next)
    } finally {
      if (payload.reason !== reason) payload.reason = reason
    }
  }, options)
}
