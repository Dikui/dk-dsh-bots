// DSH 0.3.x dispatches failed model requests as `agent/request-error` with
// `payload.failure` and `payload.provider`. DSH 0.4.x replaces it with
// `agent/request-finish`, which fires after every attempt: failures are carried
// by `payload.reason.failure` under `reason.kind` `error`/`aborted`, and the
// serving provider is `payload.config.provider`. Register the same recovery
// listener on both, adapting only failed attempts to the legacy payload shape so
// successful finishes always delegate with `next()`.
export function onRequestFailure(ctx, listener, options) {
  if (typeof ctx?.on !== 'function') return
  ctx.on('agent/request-error', listener, options)
  ctx.on('agent/request-finish', async (payload, next) => {
    const reason = payload?.reason
    // A user cancellation (the turn signal is aborted) is not a failed attempt
    // to retry or recover from. A provider-side `aborted` finish without that
    // signal is still a failure and follows the ordinary recovery path.
    if (reason?.kind === 'aborted' && payload.signal?.aborted) return next()
    if ((reason?.kind !== 'error' && reason?.kind !== 'aborted') || reason.failure === undefined) return next()
    // A few legacy listeners temporarily replace `failure` before delegating to DSH's
    // retry policy and restore it afterwards. Mirror that mutation on the original
    // finish payload (`reason.failure`) without reassigning `payload.reason`, which the
    // loop and other finish listeners read directly.
    let failure = reason.failure
    const adapted = { ...payload }
    Object.defineProperties(adapted, {
      failure: {
        enumerable: true,
        get: () => failure,
        set: (value) => {
          failure = value
          if (reason.failure !== value) {
            try {
              reason.failure = value
            } catch {
              // Do not replace payload.reason; its identity is shared with the loop.
            }
          }
        },
      },
      provider: {
        enumerable: true,
        get: () => payload.config?.provider ?? payload.provider,
      },
    })
    return listener(adapted, next)
  }, options)
}
