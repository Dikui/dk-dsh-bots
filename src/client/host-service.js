// Safe Cordis service member access for DSH 0.4 / Cordis 4.3.
//
// Cordis 4.3 normalizes dotted service names to colon keys in `reflect.props`.

const EMPTY_SESSION_STATUS = new Map()

export function hasContextProperty(ctx, name) {
  const props = ctx?.reflect?.props
  // DSH 0.4 accepts dotted keys in inject/get, but reflect.props stores colon keys only.
  return Boolean(props && Object.hasOwn(props, name.replaceAll('.', ':')))
}

export function readServiceMember(ctx, serviceName, propName) {
  const dotted = `${serviceName}.${propName}`
  const direct = ctx?.get?.(dotted)
  if (direct !== undefined) return direct
  if (hasContextProperty(ctx, dotted)) return undefined
  return ctx?.get?.(serviceName)?.[propName]
}

export function callServiceMethod(ctx, serviceName, methodName, ...args) {
  const dotted = `${serviceName}.${methodName}`
  const direct = ctx?.get?.(dotted)
  if (typeof direct === 'function') return direct(...args)
  if (hasContextProperty(ctx, dotted)) return undefined
  const service = ctx?.get?.(serviceName)
  return typeof service?.[methodName] === 'function' ? service[methodName](...args) : undefined
}

// Reactive `HostObservable` bridge for DSH 0.4's split `uiSession:sessionStatus`
// service, subscribed through a child `ctx.inject` fiber so late arrival and
// reloads never block plugin activation.
export function createSessionStatusSource(ctx) {
  const listeners = new Set()
  let disposed = false
  let active = null
  let unsubActive = null

  const emit = () => {
    if (disposed) return
    for (const listener of Array.from(listeners)) listener()
  }

  const bind = (next) => {
    if (disposed) return
    const normalized = next && typeof next.getSnapshot === 'function' ? next : null
    if (normalized === active) return
    unsubActive?.()
    unsubActive = null
    active = normalized
    if (active && typeof active.subscribe === 'function') {
      unsubActive = active.subscribe(emit)
    }
    emit()
  }

  const fiber = typeof ctx.inject === 'function'
    ? ctx.inject(['uiSession:sessionStatus'], (scope) => {
      scope.effect(() => {
        if (disposed) return () => {}
        bind(scope['uiSession:sessionStatus'])
        return () => { bind(null) }
      }, 'ds-bot: uiSession:sessionStatus')
    })
    : null

  return {
    source: {
      getSnapshot: () => (disposed ? EMPTY_SESSION_STATUS : active?.getSnapshot?.() ?? EMPTY_SESSION_STATUS),
      subscribe: (listener) => {
        if (disposed) return () => {}
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      unsubActive?.()
      unsubActive = null
      active = null
      listeners.clear()
      fiber?.dispose?.()
    },
  }
}
