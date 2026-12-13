/**
 * Stage 0 probe compaction steward (`dk-dsh-bots/steward`).
 * Runs inside `preset-dk-bot`'s isolated `compaction` realm so stock
 * `@deepseek-ai/dsh-compaction-basic` stays absent for `dk-bot` sessions
 * while `preset-standard` remains completely untouched.
 *
 * @module dk-dsh-bots/steward
 */

const PROBE_KEY = Symbol.for('dk-dsh-bots.probe')

/** Get or initialize shared process-level Stage 0 probe telemetry. */
function getProbeTelemetry() {
  let state = globalThis[PROBE_KEY]
  if (state === undefined) {
    state = {
      stewardActivatedCount: 0,
      lastActivatedAt: null,
      compactionOwner: null,
      hooksRegistered: [],
      observedEvents: [],
    }
    globalThis[PROBE_KEY] = state
  }
  return state
}

export const name = 'dk-dsh-bots/steward'
export const inject = []

/**
 * Mount the probe compaction service and non-blocking lifecycle observers.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Isolated preset plugin context.
 */
export function apply(ctx) {
  const telemetry = getProbeTelemetry()
  const stewardService = {
    owner: name,
    version: '0.0.1',
    async compactIfNeeded() {
      return null
    },
    async compactNow() {
      return null
    },
    async compactRegion() {
      throw new Error('dk-dsh-bots probe steward: compactRegion is reserved for Stage 2')
    },
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide('compaction', stewardService)
  } else {
    ctx.reflect?.provide?.('compaction', stewardService)
  }

  telemetry.stewardActivatedCount += 1
  telemetry.lastActivatedAt = Date.now()
  telemetry.compactionOwner = ctx.get?.('compaction')?.owner ?? stewardService.owner
  telemetry.hooksRegistered = [
    'agent/pre-step',
    'agent/status',
    'agent/request-error',
    'session/event',
  ]

  const recordEvent = (type, sessionId, detail) => {
    telemetry.observedEvents.push({
      time: Date.now(),
      type,
      sessionId: sessionId === undefined ? null : String(sessionId),
      detail: detail ?? null,
    })
    if (telemetry.observedEvents.length > 50) {
      telemetry.observedEvents.splice(0, telemetry.observedEvents.length - 50)
    }
  }

  if (typeof ctx.on === 'function') {
    const bind = (eventName, listener, label, options) => {
      const dispose = options === undefined ? ctx.on(eventName, listener) : ctx.on(eventName, listener, options)
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => dispose, label)
      }
    }

    bind('agent/pre-step', (payload, next) => {
      recordEvent('agent/pre-step', payload?.agent?.id ?? payload?.agent?.session?.id)
      return typeof next === 'function' ? next() : undefined
    }, 'dk-dsh-bots/steward: agent/pre-step')

    bind('agent/status', (payload) => {
      recordEvent('agent/status', payload?.agent?.id ?? payload?.agent?.session?.id, payload?.status)
    }, 'dk-dsh-bots/steward: agent/status')

    bind('agent/request-error', (payload, next) => {
      recordEvent('agent/request-error', payload?.agent?.id ?? payload?.agent?.session?.id, payload?.failure?.code)
      return typeof next === 'function' ? next() : undefined
    }, 'dk-dsh-bots/steward: agent/request-error')

    bind('session/event', (session, event) => {
      if (session?.header?.agentPreset !== 'dk-bot') return
      recordEvent(`session/event:${event?.type ?? 'unknown'}`, session?.id)
    }, 'dk-dsh-bots/steward: session/event', { global: true })
  }
}

export default { name, inject, apply }
