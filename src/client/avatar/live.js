// Shared single-RAF clock, viewport/visibility gating, pointer gaze, and React/DOM mount API.
import { createAvatarEngine } from './engine.js'
import { computeRenderPlan, renderPlanToSvgDom } from './render.js'
import { getAvatarBlueprint } from './blueprints.js'

const instances = new Set()
let rafId = null
let lastTs = 0
let reducedQuery = null
let reducedHandler = null
let intersectionObserver = null
let visibilityHandler = null
let pointerHandler = null

function isDarkTheme() {
  if (typeof document === 'undefined') return true
  const root = document.documentElement
  const attr = root?.getAttribute?.('data-theme') || root?.getAttribute?.('data-dsh-theme') || ''
  if (attr.includes('light')) return false
  if (attr.includes('dark')) return true
  if (typeof window !== 'undefined' && window.matchMedia) {
    return !window.matchMedia('(prefers-color-scheme: light)').matches
  }
  return true
}

function getReducedMotion() {
  if (typeof window === 'undefined' || !window.matchMedia) return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function ensureObserver() {
  if (intersectionObserver || typeof IntersectionObserver === 'undefined') return
  intersectionObserver = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const inst = e.target.__dkAvatarInst
      if (inst) inst.visible = e.isIntersecting
    }
  }, { threshold: 0.01 })
}

function tick(ts) {
  rafId = null
  if (instances.size === 0) {
    teardownClock()
    return
  }
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    lastTs = 0
    return
  }
  const dt = lastTs ? Math.min(0.05, (ts - lastTs) / 1000) : 1 / 60
  lastTs = ts
  const dark = isDarkTheme()
  const reduced = getReducedMotion()

  for (const inst of instances) {
    if (!inst.visible || !inst.svg) continue
    inst.engine.setReducedMotion(reduced)
    const frame = inst.engine.step(dt)
    const plan = computeRenderPlan(inst.blueprint, frame, {
      ink: inst.ink,
      size: inst.size,
      dark,
    })
    renderPlanToSvgDom(inst.svg, plan)
    inst.onFrame?.(frame, plan)
  }

  if (instances.size > 0 && typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(tick)
  }
}

function ensureClock() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  ensureObserver()
  if (!visibilityHandler) {
    visibilityHandler = () => {
      if (document.visibilityState === 'visible' && instances.size > 0 && !rafId) {
        lastTs = 0
        rafId = requestAnimationFrame(tick)
      }
    }
    document.addEventListener('visibilitychange', visibilityHandler)
  }
  if (!pointerHandler) {
    pointerHandler = (ev) => {
      for (const inst of instances) {
        if (!inst.visible || !inst.hostEl || !inst.interactive) continue
        const rect = inst.hostEl.getBoundingClientRect?.()
        if (!rect || rect.width <= 0) continue
        const cx = rect.left + rect.width * 0.5
        const cy = rect.top + rect.height * 0.5
        const dx = (ev.clientX - cx) / Math.max(120, rect.width * 2.5)
        const dy = (ev.clientY - cy) / Math.max(120, rect.height * 2.5)
        const dist = Math.hypot(dx, dy)
        if (dist < 1.35) {
          inst.engine.setPointer(dx, dy, true)
        } else {
          inst.engine.setPointer(0, 0, false)
        }
      }
    }
    window.addEventListener('pointermove', pointerHandler, { passive: true })
  }
  if (!reducedHandler && window.matchMedia) {
    reducedQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
    reducedHandler = () => {
      const red = getReducedMotion()
      for (const inst of instances) inst.engine.setReducedMotion(red)
    }
    reducedQuery.addEventListener?.('change', reducedHandler)
  }
  if (!rafId && typeof requestAnimationFrame === 'function') {
    lastTs = 0
    rafId = requestAnimationFrame(tick)
  }
}

function teardownClock() {
  if (rafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(rafId)
    rafId = null
  }
  if (visibilityHandler && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', visibilityHandler)
    visibilityHandler = null
  }
  if (pointerHandler && typeof window !== 'undefined') {
    window.removeEventListener('pointermove', pointerHandler)
    pointerHandler = null
  }
  if (reducedQuery && reducedHandler) {
    reducedQuery.removeEventListener?.('change', reducedHandler)
    reducedQuery = null
    reducedHandler = null
  }
  if (intersectionObserver) {
    intersectionObserver.disconnect()
    intersectionObserver = null
  }
  lastTs = 0
}

export function mountAvatar(container, opts = {}) {
  if (!container) return { update() {}, poke() {}, destroy() {} }
  const doc = container.ownerDocument
  const ns = 'http://www.w3.org/2000/svg'
  const svg = doc.createElementNS(ns, 'svg')
  svg.setAttribute('aria-hidden', 'true')
  svg.style.display = 'block'
  svg.style.overflow = 'visible'
  container.innerHTML = ''
  container.appendChild(svg)

  const engine = createAvatarEngine({
    botId: opts.botId || opts.avatarId || 'pebble',
    state: opts.state || 'idle',
    motion: opts.motion || 'expressive',
    size: opts.size || 36,
    reducedMotion: getReducedMotion(),
  })

  const inst = {
    hostEl: container,
    svg,
    engine,
    blueprint: opts.blueprint || getAvatarBlueprint(opts.avatarId || 'pebble'),
    ink: opts.ink,
    size: opts.size || 36,
    interactive: opts.interactive !== false,
    visible: true,
    onFrame: opts.onFrame || null,
  }

  container.__dkAvatarInst = inst
  instances.add(inst)
  ensureClock()
  intersectionObserver?.observe(container)

  const onClick = () => {
    if (inst.interactive) inst.engine.poke()
  }
  const onEnter = () => {
    if (inst.interactive) inst.engine.wake()
  }
  container.addEventListener('click', onClick)
  container.addEventListener('pointerenter', onEnter)

  // Paint initial frame synchronously so headless snapshots & first paint never flash blank.
  const initFrame = engine.step(1 / 60)
  const initPlan = computeRenderPlan(inst.blueprint, initFrame, {
    ink: inst.ink,
    size: inst.size,
    dark: isDarkTheme(),
  })
  renderPlanToSvgDom(svg, initPlan)

  return {
    update(next = {}) {
      if (next.blueprint) inst.blueprint = next.blueprint
      else if (next.avatarId) inst.blueprint = getAvatarBlueprint(next.avatarId)
      if (next.ink !== undefined) inst.ink = next.ink
      if (next.state !== undefined) engine.setState(next.state)
      if (next.motion !== undefined) engine.setMotionTier(next.motion)
      if (next.size !== undefined) {
        inst.size = next.size
        engine.setSize(next.size)
      }
      if (next.interactive !== undefined) inst.interactive = Boolean(next.interactive)
      const frame = engine.step(0.001)
      const plan = computeRenderPlan(inst.blueprint, frame, {
        ink: inst.ink,
        size: inst.size,
        dark: isDarkTheme(),
      })
      renderPlanToSvgDom(svg, plan)
    },
    poke() { return engine.poke() },
    getSnapshot() { return engine.snapshot() },
    destroy() {
      container.removeEventListener('click', onClick)
      container.removeEventListener('pointerenter', onEnter)
      intersectionObserver?.unobserve(container)
      delete container.__dkAvatarInst
      instances.delete(inst)
      if (svg.parentNode === container) container.removeChild(svg)
      if (instances.size === 0) teardownClock()
    },
  }
}

export function createBotAvatarComponent(React) {
  const { createElement: h, useEffect, useMemo, useRef } = React

  return function BotAvatar({
    botId = 'pebble',
    avatarId = 'pebble',
    blueprint = null,
    ink,
    state = 'idle',
    motion = 'expressive',
    size = 36,
    interactive = true,
    className = '',
    title,
  }) {
    const hostRef = useRef(null)
    const ctrlRef = useRef(null)

    const staticFallbackPlan = useMemo(() => {
      if (typeof document !== 'undefined' && typeof document.createElementNS === 'function') return null
      // SSR / Node test render path: compute static SVG plan cleanly with zero DOM timers.
      const bp = blueprint || getAvatarBlueprint(avatarId)
      const eng = createAvatarEngine({ botId, state, motion, size, reducedMotion: true })
      const frame = eng.step(1 / 60)
      return computeRenderPlan(bp, frame, { ink, size, dark: true })
    }, [avatarId, blueprint, botId, ink, motion, size, state])

    useEffect(() => {
      if (typeof document === 'undefined' || typeof document.createElementNS !== 'function' || !hostRef.current) return undefined
      const ctrl = mountAvatar(hostRef.current, {
        botId,
        avatarId,
        blueprint,
        ink,
        state,
        motion,
        size,
        interactive,
      })
      ctrlRef.current = ctrl
      return () => {
        ctrl.destroy()
        ctrlRef.current = null
      }
    }, [botId])

    useEffect(() => {
      ctrlRef.current?.update({ avatarId, blueprint, ink, state, motion, size, interactive })
    }, [avatarId, blueprint, ink, state, motion, size, interactive])

    if (staticFallbackPlan) {
      return h(
        'span',
        {
          className: `dkb-avatar ${className}`.trim(),
          'data-bot-id': botId,
          'data-avatar-id': avatarId,
          'data-avatar-state': state,
          title,
          style: { width: size, height: size, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' },
        },
        h(
          'svg',
          { viewBox: staticFallbackPlan.viewBox, width: size, height: size, 'aria-hidden': true },
          staticFallbackPlan.bodyPath ? h('path', { d: staticFallbackPlan.bodyPath, fill: staticFallbackPlan.fill, fillRule: 'nonzero' }) : null,
          ...staticFallbackPlan.eyePaths.map((eye, idx) =>
            h('path', { key: idx, d: eye.d, fill: staticFallbackPlan.eyeFill, opacity: eye.opacity }),
          ),
        ),
      )
    }

    return h('span', {
      ref: hostRef,
      className: `dkb-avatar ${className}`.trim(),
      'data-bot-id': botId,
      'data-avatar-id': avatarId,
      'data-avatar-state': state,
      title,
      style: {
        width: size,
        height: size,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
        cursor: interactive ? 'pointer' : 'default',
      },
    })
  }
}

export function getActiveClockCount() {
  return instances.size
}
