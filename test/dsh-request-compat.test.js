import assert from 'node:assert/strict'
import { test } from 'node:test'
import { types } from 'node:util'
import { onRequestFailure } from '../src/host/dsh-request-compat.js'

function capture() {
  const listeners = new Map()
  const ctx = {
    on(event, listener, options) {
      listeners.set(event, { listener, options })
    },
  }
  return { ctx, listeners }
}

test('request compatibility registers the same recovery listener on 0.3 error and 0.4 finish', () => {
  const { ctx, listeners } = capture()
  const options = { prepend: true }
  const listener = async () => undefined
  onRequestFailure(ctx, listener, options)
  assert.deepEqual([...listeners.keys()], ['agent/request-error', 'agent/request-finish'])
  assert.equal(listeners.get('agent/request-error').listener, listener)
  assert.equal(listeners.get('agent/request-error').options, options)
  assert.equal(listeners.get('agent/request-finish').options, options)
  onRequestFailure(undefined, listener)
  onRequestFailure({}, listener)
})

test('request compatibility lets successful and unhandled finishes delegate without calling recovery', async () => {
  const { ctx, listeners } = capture()
  let calls = 0
  onRequestFailure(ctx, async () => { calls += 1; return { kind: 'retry' } })
  const finish = listeners.get('agent/request-finish').listener
  const next = async () => ({ kind: 'retry', marker: 'downstream' })
  for (const reason of [
    { kind: 'stop' },
    { kind: 'tool-calls' },
    { kind: 'length' },
    { kind: 'filter' },
    { kind: 'error' },
    { kind: 'aborted' },
    undefined,
  ]) {
    assert.deepEqual(await finish({ agent: {}, reason, failure: { code: 'SHOULD_NOT_USE' }, provider: 'legacy' }, next),
      { kind: 'retry', marker: 'downstream' })
  }
  assert.equal(await finish({ reason: { kind: 'content-filter' } }, async () => 'next'), 'next')
  assert.equal(calls, 0)
})

test('request compatibility skips user cancellation but dispatches provider aborts and errors', async () => {
  const { ctx, listeners } = capture()
  const seen = []
  onRequestFailure(ctx, async (payload) => {
    seen.push({ failure: payload.failure, provider: payload.provider, isProxy: types.isProxy(payload) })
    return { kind: 'retry', code: payload.failure.code }
  })
  const finish = listeners.get('agent/request-finish').listener
  const legacySignal = new AbortController()
  const nextCalls = []
  const next = async () => { nextCalls.push('next'); return undefined }

  const cancelled = new AbortController()
  cancelled.abort()
  assert.equal(await finish({
    agent: { id: 'a' },
    reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'cancelled' } },
    config: { provider: 'p' },
    signal: cancelled.signal,
  }, next), undefined)
  assert.deepEqual(nextCalls, ['next'])
  assert.deepEqual(seen, [])

  const providerSignal = new AbortController()
  assert.deepEqual(await finish({
    agent: { id: 'a' },
    reason: { kind: 'aborted', failure: { code: 'TIMEOUT', message: 'provider abort' } },
    config: { provider: 'p' },
    signal: providerSignal.signal,
  }, next), { kind: 'retry', code: 'TIMEOUT' })
  assert.deepEqual(await finish({
    agent: { id: 'a' },
    reason: { kind: 'error', failure: { code: 'SERVER', message: 'upstream' } },
    config: { provider: 'p' },
    signal: legacySignal.signal,
  }, next), { kind: 'retry', code: 'SERVER' })
  assert.deepEqual(seen, [
    { failure: { code: 'TIMEOUT', message: 'provider abort' }, provider: 'p', isProxy: false },
    { failure: { code: 'SERVER', message: 'upstream' }, provider: 'p', isProxy: false },
  ])
})

test('request compatibility adapts failure and provider as a plain object with write-through mutation', async () => {
  const { ctx, listeners } = capture()
  const original = { code: 'INVALID_REQUEST', status: 400, message: 'bad' }
  const normalized = { ...original, code: 'SERVER' }
  let dispatchCount = 0
  onRequestFailure(ctx, async (payload, next) => {
    assert.equal(Object.getPrototypeOf(payload), Object.prototype)
    assert.equal(types.isProxy(payload), false)
    assert.equal(payload.failure, original)
    assert.equal(payload.provider, 'provider-from-config')
    assert.equal(payload.agent.id, 'a1')
    assert.equal(payload.turn, 2)
    dispatchCount += 1
    payload.failure = normalized
    try {
      // The DSH retry policy downstream reads the original finish payload, not the
      // adapted spread, so the normalized failure must be visible on reason.failure.
      const action = await next()
      return action
    } finally {
      payload.failure = original
    }
  })
  const finish = listeners.get('agent/request-finish').listener
  const reason = { kind: 'error', failure: original }
  const payload = {
    agent: { id: 'a1' },
    turn: 2,
    step: 1,
    config: { provider: 'provider-from-config', model: 'm' },
    reason,
    provider: 'old-provider',
  }
  const action = await finish(payload, async () => {
    assert.equal(reason.failure, normalized)
    return { kind: 'retry' }
  })
  assert.deepEqual(action, { kind: 'retry' })
  assert.equal(dispatchCount, 1)
  assert.equal(reason.failure, original)
  assert.equal(payload.provider, 'old-provider')
  assert.equal(Object.hasOwn(payload, 'failure'), false)
})

test('request compatibility falls back to legacy provider only when finish config has none', async () => {
  const { ctx, listeners } = capture()
  const providers = []
  onRequestFailure(ctx, async payload => { providers.push(payload.provider) })
  const finish = listeners.get('agent/request-finish').listener
  const failure = { code: 'SERVER' }
  await finish({ reason: { kind: 'error', failure }, config: { provider: 'hello' } })
  await finish({ reason: { kind: 'error', failure }, config: {}, provider: 'fallback' })
  await finish({ reason: { kind: 'error', failure } })
  assert.deepEqual(providers, ['hello', 'fallback', undefined])
})
